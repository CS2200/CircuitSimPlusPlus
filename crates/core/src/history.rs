//! History journal: schema-aware document diffs and the payload codec.
//!
//! This module owns the document patch model, the state/event/keyframe
//! structures, and the schema-specific payload encoding (payload v1). The
//! production frame container in [`crate::history_file`] wraps these payloads
//! in CRC-checked, hash-chained, append-only frames. The TypeScript code under
//! `frontend/src/model/history*.ts` remains the research harness; the app calls
//! this Rust module rather than reimplementing the format in the renderer.
//!
//! The format is deliberately self-contained and versioned. A journal is a base
//! [`Document`] plus states whose patches apply to their parent, undo/redo and
//! session events, and optional replay keyframes.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Cursor, Write};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value as Json};
use thiserror::Error;

use crate::format::{
    Circuit, Component, Document, Endpoint, Rotation, Settings, Signature, Wire, FORMAT_NAME,
    FORMAT_VERSION,
};

/// On-disk history container magic/version (legacy single-blob wrapper; the
/// production frame container lives in [`crate::history_file`]).
const FILE_MAGIC: &[u8; 4] = b"CSXH";
const FILE_VERSION: u8 = 1;
/// Binary payload schema version (separate from the `.csx` format version and
/// from the container version). The first shipped payload is **v1**.
pub const PAYLOAD_VERSION: u8 = 1;
/// Backwards-compatible alias used by the prototype codec.
const BINARY_VERSION: u8 = PAYLOAD_VERSION;
/// Default zstd level for the interactive path.
pub const DEFAULT_ZSTD_LEVEL: i32 = 12;
/// Array diff quadratic-work cap; larger changes fall back to a replacement run.
const LCS_LIMIT: usize = 1_000_000;

// -----------------------------------------------------------------------------
// Untrusted-input limits
// -----------------------------------------------------------------------------
//
// A history file is student-controlled. Every count, length and depth read from
// disk must be bounded before it drives an allocation or recursion.

/// Largest accepted string in a payload.
pub const MAX_STRING_BYTES: usize = 1 << 20;
/// Largest accepted metadata/attrs JSON tree (serialized bytes).
pub const MAX_JSON_BYTES: usize = 4 << 20;
/// Largest accepted JSON nesting depth.
pub const MAX_JSON_DEPTH: usize = 64;
/// Largest accepted JSON array/object member count.
pub const MAX_JSON_ITEMS: usize = 1_000_000;
/// Largest accepted journal state count.
pub const MAX_STATES: usize = 1_000_000;
/// Largest accepted journal event count.
pub const MAX_EVENTS: usize = 1_000_000;
/// Largest accepted per-event metadata object.
pub const MAX_EVENT_META_BYTES: usize = 64 << 10;
/// Largest accepted document/circuit array count.
pub const MAX_DOCUMENT_ITEMS: usize = 1_000_000;

#[derive(Debug, Error)]
pub enum HistoryError {
    #[error("history io: {0}")]
    Io(#[from] std::io::Error),
    #[error("history json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("history format: {0}")]
    Format(String),
    #[error("history conflict: {0}")]
    Conflict(String),
}

/// A field-level patch for a component. `None` means unchanged; for optional
/// fields, `Some(None)` means remove the field.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ComponentPatch {
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub type_: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pos: Option<[i32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rot: Option<Rotation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name_pos: Option<Option<Rotation>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attrs: Option<Map<String, Json>>,
}

/// A field-level patch for a wire. Optional fields use `Some(None)` to delete.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WirePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub a: Option<Endpoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub b: Option<Endpoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub points: Option<Vec<[f64; 2]>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub midpoints: Option<Vec<[f64; 2]>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flip: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CircuitPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub components: Option<Vec<ArrayOp<Component, ComponentPatch>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wires: Option<Vec<ArrayOp<Wire, WirePatch>>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DocumentPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Settings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<Signature>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub circuits: Option<Vec<ArrayOp<Circuit, CircuitPatch>>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum ArrayOp<T, P> {
    /// Keep `n` unchanged items.
    Equal(usize),
    /// Modify consecutive items; `None` means leave that item unchanged.
    Modify(Vec<Option<P>>),
    /// Delete `n` items.
    Delete(usize),
    /// Insert these full items.
    Add(Vec<T>),
}

/// The provenance event registry.
///
/// Numeric codes are part of payload v1 and must never be reused. Unknown
/// optional codes survive a round-trip as [`EventKind::Other`] so a newer file
/// can pass through an older reader without losing its hidden events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EventKind {
    Commit,
    Undo,
    Redo,
    Open,
    Close,
    /// Old JSON-based (or older binary) file converted to this container.
    Migration,
    Save,
    Autosave,
    Recovery,
    Import,
    Export,
    Compaction,
    Copy,
    Fork,
    Rename,
    Move,
    Submission,
    Seal,
    /// An event kind this reader does not know. Preserved verbatim.
    Other(u8),
}

impl EventKind {
    /// Stable payload-v1 wire code.
    pub fn code(self) -> u8 {
        match self {
            EventKind::Commit => 0,
            EventKind::Undo => 1,
            EventKind::Redo => 2,
            EventKind::Open => 3,
            EventKind::Close => 4,
            EventKind::Migration => 5,
            EventKind::Save => 6,
            EventKind::Autosave => 7,
            EventKind::Recovery => 8,
            EventKind::Import => 9,
            EventKind::Export => 10,
            EventKind::Compaction => 11,
            EventKind::Copy => 12,
            EventKind::Fork => 13,
            EventKind::Rename => 14,
            EventKind::Move => 15,
            EventKind::Submission => 16,
            EventKind::Seal => 17,
            EventKind::Other(code) => code,
        }
    }

    /// Decode a wire code; unrecognised codes become [`EventKind::Other`].
    pub fn from_code(code: u8) -> Self {
        match code {
            0 => EventKind::Commit,
            1 => EventKind::Undo,
            2 => EventKind::Redo,
            3 => EventKind::Open,
            4 => EventKind::Close,
            5 => EventKind::Migration,
            6 => EventKind::Save,
            7 => EventKind::Autosave,
            8 => EventKind::Recovery,
            9 => EventKind::Import,
            10 => EventKind::Export,
            11 => EventKind::Compaction,
            12 => EventKind::Copy,
            13 => EventKind::Fork,
            14 => EventKind::Rename,
            15 => EventKind::Move,
            16 => EventKind::Submission,
            17 => EventKind::Seal,
            other => EventKind::Other(other),
        }
    }

    /// Lower-case registry name for viewers and diagnostics.
    pub fn name(self) -> &'static str {
        match self {
            EventKind::Commit => "commit",
            EventKind::Undo => "undo",
            EventKind::Redo => "redo",
            EventKind::Open => "open",
            EventKind::Close => "close",
            EventKind::Migration => "migration",
            EventKind::Save => "save",
            EventKind::Autosave => "autosave",
            EventKind::Recovery => "recovery",
            EventKind::Import => "import",
            EventKind::Export => "export",
            EventKind::Compaction => "compaction",
            EventKind::Copy => "copy",
            EventKind::Fork => "fork",
            EventKind::Rename => "rename",
            EventKind::Move => "move",
            EventKind::Submission => "submission",
            EventKind::Seal => "seal",
            EventKind::Other(_) => "other",
        }
    }
}

/// Schema version stamped on newly written events.
pub const EVENT_SCHEMA_VERSION: u16 = 1;

/// Reserved event-metadata keys (formal provenance contract).
pub mod meta_keys {
    /// `"app"`, `"editor"`, `"import"`, `"migration"`, `"staff"`.
    pub const ACTOR: &str = "app.actor";
    /// Numeric session id for one editor run.
    pub const SESSION: &str = "app.session";
}

fn default_event_schema() -> u16 {
    EVENT_SCHEMA_VERSION
}

fn is_default_event_schema(value: &u16) -> bool {
    *value == EVENT_SCHEMA_VERSION
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryState {
    pub id: usize,
    pub at_ms: u64,
    pub label: String,
    pub parent: Option<usize>,
    /// `None` only for the base state.
    pub patch: Option<DocumentPatch>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryEvent {
    /// Event schema version. New events are stamped with
    /// [`EVENT_SCHEMA_VERSION`]; readers accept older ones.
    #[serde(
        default = "default_event_schema",
        skip_serializing_if = "is_default_event_schema"
    )]
    pub schema: u16,
    pub at_ms: u64,
    pub kind: EventKind,
    pub label: String,
    pub state: usize,
    /// Arbitrary event details (migration source/version, staff note, …).
    /// Bounded on read/write (see the `MAX_*` constants).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<Map<String, Json>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryKeyframe {
    pub state: usize,
    pub document: Document,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryJournal {
    pub base: Document,
    pub states: Vec<HistoryState>,
    pub events: Vec<HistoryEvent>,
    pub head: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keyframes: Option<Vec<HistoryKeyframe>>,
    /// Arbitrary file metadata (AI notice, provenance annotations, migration
    /// details). Kept out of the document so it never affects `.csx` semantics.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Json>>,
}

/// One append-only history block: a base document (first block only), a run of
/// sequential states, and the events recorded alongside them.
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryBlock {
    /// The id the first state must have; ids are sequential within a block.
    pub first_state: usize,
    /// Present only on the first block (state 0): the journal's root document.
    pub base: Option<Document>,
    pub states: Vec<HistoryState>,
    pub events: Vec<HistoryEvent>,
    /// Optional, skippable extension fields for this block. Unknown keys are
    /// preserved across a rewrite.
    pub ext: Option<Map<String, Json>>,
}

// -----------------------------------------------------------------------------
// Diffs
// -----------------------------------------------------------------------------

fn diff_component(before: &Component, after: &Component) -> Option<ComponentPatch> {
    let mut patch = ComponentPatch::default();
    if before.type_ != after.type_ {
        patch.type_ = Some(after.type_.clone());
    }
    if before.pos != after.pos {
        patch.pos = Some(after.pos);
    }
    if before.rot != after.rot {
        patch.rot = Some(after.rot);
    }
    if before.name != after.name {
        patch.name = Some(after.name.clone());
    }
    if before.name_pos != after.name_pos {
        patch.name_pos = Some(after.name_pos);
    }
    if before.attrs != after.attrs {
        patch.attrs = Some(after.attrs.clone());
    }
    if patch == ComponentPatch::default() {
        None
    } else {
        Some(patch)
    }
}

fn diff_wire(before: &Wire, after: &Wire) -> Option<WirePatch> {
    let mut patch = WirePatch::default();
    if before.a != after.a {
        patch.a = Some(after.a.clone());
    }
    if before.b != after.b {
        patch.b = Some(after.b.clone());
    }
    if before.points != after.points {
        patch.points = Some(after.points.clone());
    }
    if before.name != after.name {
        patch.name = Some(after.name.clone());
    }
    if before.midpoints != after.midpoints {
        patch.midpoints = Some(after.midpoints.clone());
    }
    if before.flip != after.flip {
        patch.flip = Some(after.flip);
    }
    if patch == WirePatch::default() {
        None
    } else {
        Some(patch)
    }
}

fn lcs_matches(old: &[String], new: &[String]) -> Vec<(usize, usize)> {
    let n = old.len();
    let m = new.len();
    if n == 0 || m == 0 || n.saturating_mul(m) > LCS_LIMIT {
        return Vec::new();
    }
    let width = m + 1;
    let mut table = vec![0u32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[i * width + j] = if old[i] == new[j] {
                table[(i + 1) * width + j + 1] + 1
            } else {
                table[(i + 1) * width + j].max(table[i * width + j + 1])
            };
        }
    }
    let mut out = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if old[i] == new[j] {
            out.push((i, j));
            i += 1;
            j += 1;
        } else if table[(i + 1) * width + j] >= table[i * width + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

fn diff_array<T: Clone, P>(
    before: &[T],
    after: &[T],
    key_of: impl Fn(&T) -> String,
    equal: impl Fn(&T, &T) -> bool,
    diff_item: impl Fn(&T, &T) -> Option<P>,
) -> Option<Vec<ArrayOp<T, P>>> {
    if before.len() == after.len() && before.iter().zip(after).all(|(a, b)| equal(a, b)) {
        return None;
    }

    let mut prefix = 0;
    while prefix < before.len() && prefix < after.len() && equal(&before[prefix], &after[prefix]) {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < before.len() - prefix
        && suffix < after.len() - prefix
        && equal(
            &before[before.len() - 1 - suffix],
            &after[after.len() - 1 - suffix],
        )
    {
        suffix += 1;
    }
    let old_end = before.len() - suffix;
    let new_end = after.len() - suffix;
    let mut ops: Vec<ArrayOp<T, P>> = Vec::new();
    if prefix > 0 {
        ops.push(ArrayOp::Equal(prefix));
    }

    let matches = lcs_matches(
        &before[prefix..old_end]
            .iter()
            .map(&key_of)
            .collect::<Vec<_>>(),
        &after[prefix..new_end]
            .iter()
            .map(&key_of)
            .collect::<Vec<_>>(),
    );
    let mut old_cursor = 0;
    let mut new_cursor = 0;
    for (old_at, new_at) in matches {
        if old_at > old_cursor {
            ops.push(ArrayOp::Delete(old_at - old_cursor));
        }
        if new_at > new_cursor {
            ops.push(ArrayOp::Add(
                after[prefix + new_cursor..prefix + new_at].to_vec(),
            ));
        }
        let a = &before[prefix + old_at];
        let b = &after[prefix + new_at];
        if equal(a, b) {
            match ops.last_mut() {
                Some(ArrayOp::Equal(n)) => *n += 1,
                _ => ops.push(ArrayOp::Equal(1)),
            }
        } else if let Some(patch) = diff_item(a, b) {
            ops.push(ArrayOp::Modify(vec![Some(patch)]));
        } else {
            match ops.last_mut() {
                Some(ArrayOp::Equal(n)) => *n += 1,
                _ => ops.push(ArrayOp::Equal(1)),
            }
        }
        old_cursor = old_at + 1;
        new_cursor = new_at + 1;
    }
    if old_end - prefix > old_cursor {
        ops.push(ArrayOp::Delete(old_end - prefix - old_cursor));
    }
    if new_end - prefix > new_cursor {
        ops.push(ArrayOp::Add(after[prefix + new_cursor..new_end].to_vec()));
    }

    if ops.iter().any(|op| !matches!(op, ArrayOp::Equal(_))) {
        Some(ops)
    } else {
        None
    }
}

fn diff_circuit(before: &Circuit, after: &Circuit) -> Option<CircuitPatch> {
    let mut patch = CircuitPatch::default();
    if before.name != after.name {
        patch.name = Some(after.name.clone());
    }
    patch.components = diff_array(
        &before.components,
        &after.components,
        |c| c.id.clone(),
        |a, b| a == b,
        diff_component,
    );
    patch.wires = diff_array(
        &before.wires,
        &after.wires,
        |w| serde_json::to_string(&(&w.a, &w.b)).unwrap_or_else(|_| String::new()),
        |a, b| a == b,
        diff_wire,
    );
    if patch == CircuitPatch::default() {
        None
    } else {
        Some(patch)
    }
}

/// Diff two documents into a state patch. Returns `None` when they are equal.
pub fn diff_document(before: &Document, after: &Document) -> Option<DocumentPatch> {
    let mut patch = DocumentPatch::default();
    if before.name != after.name {
        patch.name = Some(after.name.clone());
    }
    if before.notice != after.notice {
        patch.notice = Some(after.notice.clone());
    }
    if before.settings != after.settings {
        patch.settings = Some(after.settings.clone());
    }
    if before.signature != after.signature {
        patch.signature = Some(after.signature.clone());
    }
    patch.circuits = diff_array(
        &before.circuits,
        &after.circuits,
        |c| c.name.clone(),
        |a, b| a == b,
        diff_circuit,
    );
    if patch == DocumentPatch::default() {
        None
    } else {
        Some(patch)
    }
}

// -----------------------------------------------------------------------------
// Applying a patch
// -----------------------------------------------------------------------------

fn apply_component(before: &Component, patch: Option<&ComponentPatch>) -> Component {
    let mut out = before.clone();
    if let Some(p) = patch {
        if let Some(v) = &p.type_ {
            out.type_ = v.clone();
        }
        if let Some(v) = p.pos {
            out.pos = v;
        }
        if let Some(v) = p.rot {
            out.rot = v;
        }
        if let Some(v) = &p.name {
            out.name = v.clone();
        }
        if let Some(v) = p.name_pos {
            out.name_pos = v;
        }
        if let Some(v) = &p.attrs {
            out.attrs = v.clone();
        }
    }
    out
}

fn apply_wire(before: &Wire, patch: Option<&WirePatch>) -> Wire {
    let mut out = before.clone();
    if let Some(p) = patch {
        if let Some(v) = &p.a {
            out.a = v.clone();
        }
        if let Some(v) = &p.b {
            out.b = v.clone();
        }
        if let Some(v) = &p.points {
            out.points = v.clone();
        }
        if let Some(v) = &p.name {
            out.name = v.clone();
        }
        if let Some(v) = &p.midpoints {
            out.midpoints = v.clone();
        }
        if let Some(v) = p.flip {
            out.flip = v;
        }
    }
    out
}

/// Apply array operations, rejecting any op whose range is out of bounds.
///
/// History patches are untrusted input: an `Equal(usize::MAX)` or
/// `Delete(len + 1)` must return an error, never panic or silently truncate.
/// All cursor arithmetic uses checked adds so hostile counts cannot wrap.
fn apply_array<T: Clone, P>(
    before: &[T],
    ops: &[ArrayOp<T, P>],
    apply_item: impl Fn(&T, Option<&P>) -> Result<T, HistoryError>,
) -> Result<Vec<T>, HistoryError> {
    let mut out = Vec::with_capacity(before.len());
    let mut cursor = 0usize;
    for (index, op) in ops.iter().enumerate() {
        match op {
            ArrayOp::Equal(n) => {
                let end = cursor.checked_add(*n).ok_or_else(|| {
                    HistoryError::Format(format!("array op {index} skips past the end"))
                })?;
                if end > before.len() {
                    return Err(HistoryError::Format(format!(
                        "array op {index} keeps {n} items but only {} remain",
                        before.len() - cursor
                    )));
                }
                out.extend_from_slice(&before[cursor..end]);
                cursor = end;
            }
            ArrayOp::Delete(n) => {
                let end = cursor.checked_add(*n).ok_or_else(|| {
                    HistoryError::Format(format!("array op {index} skips past the end"))
                })?;
                if end > before.len() {
                    return Err(HistoryError::Format(format!(
                        "array op {index} deletes {n} items but only {} remain",
                        before.len() - cursor
                    )));
                }
                cursor = end;
            }
            ArrayOp::Add(items) => out.extend(items.iter().cloned()),
            ArrayOp::Modify(patches) => {
                let end = cursor.checked_add(patches.len()).ok_or_else(|| {
                    HistoryError::Format(format!("array op {index} modifies past the end"))
                })?;
                if end > before.len() {
                    return Err(HistoryError::Format(format!(
                        "array op {index} modifies {} items but only {} remain",
                        patches.len(),
                        before.len() - cursor
                    )));
                }
                for patch in patches {
                    out.push(apply_item(&before[cursor], patch.as_ref())?);
                    cursor += 1;
                }
            }
        }
    }
    out.extend_from_slice(&before[cursor..]);
    Ok(out)
}

fn apply_circuit(before: &Circuit, patch: Option<&CircuitPatch>) -> Result<Circuit, HistoryError> {
    let mut out = before.clone();
    if let Some(p) = patch {
        if let Some(v) = &p.name {
            out.name = v.clone();
        }
        if let Some(ops) = &p.components {
            out.components = apply_array(&before.components, ops, |item, patch| {
                Ok(apply_component(item, patch))
            })?;
        }
        if let Some(ops) = &p.wires {
            out.wires = apply_array(&before.wires, ops, |item, patch| {
                Ok(apply_wire(item, patch))
            })?;
        }
    }
    Ok(out)
}

/// Apply a state patch to a document, returning the next document.
///
/// This compatibility wrapper is for patches produced by [`diff_document`],
/// which are well formed by construction. Use
/// [`try_apply_document_patch`] when the patch came from disk or another
/// untrusted source.
pub fn apply_document_patch(before: &Document, patch: &DocumentPatch) -> Document {
    try_apply_document_patch(before, patch)
        .expect("apply_document_patch called with a malformed patch")
}

/// Fallible variant of [`apply_document_patch`] for untrusted/corrupt input.
pub fn try_apply_document_patch(
    before: &Document,
    patch: &DocumentPatch,
) -> Result<Document, HistoryError> {
    let mut out = before.clone();
    if let Some(v) = &patch.name {
        out.name = v.clone();
    }
    if let Some(v) = &patch.notice {
        out.notice = v.clone();
    }
    if let Some(v) = &patch.settings {
        out.settings = v.clone();
    }
    if let Some(v) = &patch.signature {
        out.signature = v.clone();
    }
    if let Some(ops) = &patch.circuits {
        out.circuits = apply_array(&before.circuits, ops, apply_circuit)?;
    }
    Ok(out)
}

/// Reconstruct a state by walking its parent chain and applying patches.
pub fn reconstruct(journal: &HistoryJournal, state: usize) -> Result<Document, HistoryError> {
    let keyframes: HashMap<usize, &Document> = journal
        .keyframes
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|k| (k.state, &k.document))
        .collect();
    let mut chain = Vec::new();
    let mut visited = HashSet::new();
    let mut cursor = Some(state);
    while let Some(id) = cursor {
        if keyframes.contains_key(&id) {
            break;
        }
        if !visited.insert(id) {
            return Err(HistoryError::Format(format!(
                "history parent cycle at state {id}"
            )));
        }
        let record = journal
            .states
            .get(id)
            .ok_or_else(|| HistoryError::Format(format!("no history state {id}")))?;
        cursor = record.parent;
        // The base is the journal document itself; it has no patch to apply.
        if cursor.is_some() {
            chain.push(id);
        }
    }
    let mut doc = keyframes
        .get(&cursor.unwrap_or(0))
        .map(|d| (*d).clone())
        .unwrap_or_else(|| journal.base.clone());
    for id in chain.into_iter().rev() {
        let record = &journal.states[id];
        let patch = record
            .patch
            .as_ref()
            .ok_or_else(|| HistoryError::Format(format!("state {id} has no patch")))?;
        doc = try_apply_document_patch(&doc, patch)?;
    }
    Ok(doc)
}

// -----------------------------------------------------------------------------
// Recorder (undo-step boundary + keyframe policy)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default)]
pub struct RecorderOptions {
    pub at_ms: u64,
    /// Keyframe every N undo steps along the current branch (0 = off).
    pub keyframe_every: usize,
    /// Keyframe when work resumes after at least this gap (0 = off).
    pub keyframe_gap_ms: u64,
    /// Hard upper bound between keyframes (0 = off).
    pub keyframe_max_states: usize,
    /// Minimum steps between time-gap keyframes.
    pub keyframe_min_states: usize,
}

/// Records one state per undo step. The caller should call `commit` once after
/// a completed gesture/command, not for every pointer move.
pub struct HistoryRecorder {
    journal: HistoryJournal,
    current: Document,
    path: Vec<usize>,
    redo: Vec<usize>,
    depths: Vec<usize>,
    last_keyframe_at: u64,
    last_keyframe_depth: usize,
    options: RecorderOptions,
}

impl HistoryRecorder {
    pub fn new(base: Document, options: RecorderOptions) -> Self {
        let wants_keyframes = options.keyframe_every > 0
            || options.keyframe_gap_ms > 0
            || options.keyframe_max_states > 0;
        let journal = HistoryJournal {
            base: base.clone(),
            states: vec![HistoryState {
                id: 0,
                at_ms: options.at_ms,
                label: "initial".into(),
                parent: None,
                patch: None,
            }],
            events: Vec::new(),
            head: 0,
            keyframes: if wants_keyframes {
                Some(Vec::new())
            } else {
                None
            },
            metadata: None,
        };
        Self {
            journal,
            current: base,
            path: vec![0],
            redo: Vec::new(),
            depths: vec![0],
            last_keyframe_at: options.at_ms,
            last_keyframe_depth: 0,
            options,
        }
    }

    pub fn journal(&self) -> &HistoryJournal {
        &self.journal
    }

    pub fn current(&self) -> &Document {
        &self.current
    }

    /// Record `document` as a new state if it changed. Returns the state id.
    pub fn commit(
        &mut self,
        document: &Document,
        label: impl Into<String>,
        at_ms: u64,
    ) -> Option<usize> {
        let patch = diff_document(&self.current, document)?;
        let id = self.journal.states.len();
        let parent = self.journal.head;
        let depth = self.depths[parent] + 1;
        let label = label.into();
        self.journal.states.push(HistoryState {
            id,
            at_ms,
            label: label.clone(),
            parent: Some(parent),
            patch: Some(patch),
        });
        self.journal.events.push(HistoryEvent {
            schema: EVENT_SCHEMA_VERSION,
            at_ms,
            kind: EventKind::Commit,
            label,
            state: id,
            meta: None,
        });
        self.depths.push(depth);
        self.path.push(id);
        self.redo.clear();
        self.journal.head = id;
        self.current = document.clone();

        let by_depth =
            self.options.keyframe_every > 0 && depth.is_multiple_of(self.options.keyframe_every);
        let by_gap = self.options.keyframe_gap_ms > 0
            && at_ms.saturating_sub(self.last_keyframe_at) >= self.options.keyframe_gap_ms
            && depth.saturating_sub(self.last_keyframe_depth) >= self.options.keyframe_min_states;
        let by_max = self.options.keyframe_max_states > 0
            && depth.saturating_sub(self.last_keyframe_depth) >= self.options.keyframe_max_states;
        if by_depth || by_gap || by_max {
            if let Some(keyframes) = &mut self.journal.keyframes {
                keyframes.push(HistoryKeyframe {
                    state: id,
                    document: document.clone(),
                });
                self.last_keyframe_at = at_ms;
                self.last_keyframe_depth = depth;
            }
        }
        Some(id)
    }

    /// Move one step back. The document is reconstructed from the journal.
    pub fn undo(&mut self, label: impl Into<String>, at_ms: u64) -> Result<bool, HistoryError> {
        if self.path.len() <= 1 {
            return Ok(false);
        }
        let leaving = self.path.pop().unwrap();
        self.redo.push(leaving);
        self.journal.head = *self.path.last().unwrap();
        self.current = reconstruct(&self.journal, self.journal.head)?;
        self.journal.events.push(HistoryEvent {
            schema: EVENT_SCHEMA_VERSION,
            at_ms,
            kind: EventKind::Undo,
            label: label.into(),
            state: self.journal.head,
            meta: None,
        });
        Ok(true)
    }

    /// Move one step forward after an undo.
    pub fn redo(&mut self, label: impl Into<String>, at_ms: u64) -> Result<bool, HistoryError> {
        let Some(target) = self.redo.pop() else {
            return Ok(false);
        };
        self.path.push(target);
        self.journal.head = target;
        self.current = reconstruct(&self.journal, target)?;
        self.journal.events.push(HistoryEvent {
            schema: EVENT_SCHEMA_VERSION,
            at_ms,
            kind: EventKind::Redo,
            label: label.into(),
            state: target,
            meta: None,
        });
        Ok(true)
    }

    /// Record an arbitrary event at the current head. Used for session
    /// boundaries, format migrations and any future provenance annotations.
    pub fn record_event(
        &mut self,
        kind: EventKind,
        label: impl Into<String>,
        at_ms: u64,
        meta: Option<Map<String, Json>>,
    ) {
        self.journal.events.push(HistoryEvent {
            schema: EVENT_SCHEMA_VERSION,
            at_ms,
            kind,
            label: label.into(),
            state: self.journal.head,
            meta,
        });
    }

    /// Record an app/session boundary at the current head.
    pub fn session(&mut self, kind: EventKind, at_ms: u64) {
        debug_assert!(matches!(kind, EventKind::Open | EventKind::Close));
        self.record_event(
            kind,
            match kind {
                EventKind::Open => "open",
                EventKind::Close => "close",
                _ => "session",
            },
            at_ms,
            None,
        );
    }
}

// -----------------------------------------------------------------------------
// Schema-specific binary
// -----------------------------------------------------------------------------

struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    fn new() -> Self {
        Self { buf: Vec::new() }
    }

    fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    fn vu(&mut self, mut v: u64) {
        while v >= 0x80 {
            self.buf.push((v as u8 & 0x7f) | 0x80);
            v >>= 7;
        }
        self.buf.push(v as u8);
    }

    fn sv(&mut self, v: i64) {
        // Standard zigzag; the shift form handles i64::MIN without overflow.
        self.vu(((v << 1) ^ (v >> 63)) as u64);
    }

    fn f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn str(&mut self, v: &str) -> Result<(), HistoryError> {
        if v.len() > MAX_STRING_BYTES {
            return Err(HistoryError::Format(format!(
                "history string is too large ({} bytes, cap {MAX_STRING_BYTES})",
                v.len()
            )));
        }
        self.vu(v.len() as u64);
        self.buf.extend_from_slice(v.as_bytes());
        Ok(())
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn u8(&mut self) -> Result<u8, HistoryError> {
        let byte = *self
            .buf
            .get(self.pos)
            .ok_or_else(|| HistoryError::Format("unexpected end of history".into()))?;
        self.pos += 1;
        Ok(byte)
    }

    fn vu(&mut self) -> Result<u64, HistoryError> {
        let mut shift = 0;
        let mut out = 0u64;
        loop {
            let byte = self.u8()?;
            out |= ((byte & 0x7f) as u64) << shift;
            if byte & 0x80 == 0 {
                return Ok(out);
            }
            shift += 7;
            if shift >= 64 {
                return Err(HistoryError::Format("invalid varint".into()));
            }
        }
    }

    fn sv(&mut self) -> Result<i64, HistoryError> {
        let n = self.vu()?;
        Ok(((n >> 1) as i64) ^ (-((n & 1) as i64)))
    }

    fn f64(&mut self) -> Result<f64, HistoryError> {
        let end = self
            .pos
            .checked_add(8)
            .ok_or_else(|| HistoryError::Format("f64 offset overflow".into()))?;
        let bytes = self
            .buf
            .get(self.pos..end)
            .ok_or_else(|| HistoryError::Format("truncated f64".into()))?;
        self.pos = end;
        let mut arr = [0u8; 8];
        arr.copy_from_slice(bytes);
        Ok(f64::from_le_bytes(arr))
    }

    fn str(&mut self) -> Result<String, HistoryError> {
        let n = usize::try_from(self.vu()?)
            .map_err(|_| HistoryError::Format("string length does not fit usize".into()))?;
        if n > MAX_STRING_BYTES {
            return Err(HistoryError::Format(format!(
                "history string is too large ({n} bytes)"
            )));
        }
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| HistoryError::Format("string length overflow".into()))?;
        let bytes = self
            .buf
            .get(self.pos..end)
            .ok_or_else(|| HistoryError::Format("truncated string".into()))?;
        self.pos = end;
        String::from_utf8(bytes.to_vec())
            .map_err(|_| HistoryError::Format("history string is not UTF-8".into()))
    }

    fn at_end(&self) -> bool {
        self.pos == self.buf.len()
    }
}

fn component_id_number(value: &str) -> Option<u64> {
    let rest = value.strip_prefix('c')?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = rest.parse::<u64>().ok()?;
    // Only the canonical spelling can take the numeric short form; `c01`
    // must round-trip as a string, not silently become `c1`.
    (format!("c{n}") == value).then_some(n)
}

fn is_component_id(value: &str) -> bool {
    component_id_number(value).is_some()
}

fn collect_string(value: &str, counts: &mut BTreeMap<String, usize>) {
    if !is_component_id(value) {
        *counts.entry(value.to_string()).or_insert(0) += 1;
    }
}

fn collect_json_strings(value: &Json, counts: &mut BTreeMap<String, usize>) {
    match value {
        Json::String(s) => collect_string(s, counts),
        Json::Array(items) => {
            for item in items {
                collect_json_strings(item, counts);
            }
        }
        Json::Object(map) => collect_map_strings(map, counts),
        _ => {}
    }
}

fn collect_map_strings(map: &Map<String, Json>, counts: &mut BTreeMap<String, usize>) {
    for (key, value) in map {
        collect_string(key, counts);
        collect_json_strings(value, counts);
    }
}

fn collect_endpoint_strings(endpoint: &Endpoint, counts: &mut BTreeMap<String, usize>) {
    match endpoint {
        Endpoint::Pin(pin) => {
            collect_string(&pin.comp, counts);
            collect_string(&pin.pin, counts);
        }
        Endpoint::Join(_) => {}
        Endpoint::Free(_) => {}
    }
}

fn collect_component_strings(comp: &Component, counts: &mut BTreeMap<String, usize>) {
    collect_string(&comp.id, counts);
    collect_string(&comp.type_, counts);
    collect_string(&comp.name, counts);
    collect_map_strings(&comp.attrs, counts);
}

fn collect_wire_strings(wire: &Wire, counts: &mut BTreeMap<String, usize>) {
    collect_endpoint_strings(&wire.a, counts);
    collect_endpoint_strings(&wire.b, counts);
    if let Some(name) = &wire.name {
        collect_string(name, counts);
    }
}

fn collect_circuit_strings(circuit: &Circuit, counts: &mut BTreeMap<String, usize>) {
    collect_string(&circuit.name, counts);
    for comp in &circuit.components {
        collect_component_strings(comp, counts);
    }
    for wire in &circuit.wires {
        collect_wire_strings(wire, counts);
    }
}

fn collect_document_strings(doc: &Document, counts: &mut BTreeMap<String, usize>) {
    collect_string(&doc.name, counts);
    collect_string(&doc.notice, counts);
    collect_string(&doc.signature.algo, counts);
    collect_string(&doc.signature.digest, counts);
    collect_string(&doc.settings.delay_table, counts);
    for circuit in &doc.circuits {
        collect_circuit_strings(circuit, counts);
    }
}

fn collect_component_patch_strings(patch: &ComponentPatch, counts: &mut BTreeMap<String, usize>) {
    if let Some(v) = &patch.type_ {
        collect_string(v, counts);
    }
    if let Some(v) = &patch.name {
        collect_string(v, counts);
    }
    if let Some(attrs) = &patch.attrs {
        collect_map_strings(attrs, counts);
    }
}

fn collect_wire_patch_strings(patch: &WirePatch, counts: &mut BTreeMap<String, usize>) {
    if let Some(v) = &patch.a {
        collect_endpoint_strings(v, counts);
    }
    if let Some(v) = &patch.b {
        collect_endpoint_strings(v, counts);
    }
    if let Some(Some(v)) = &patch.name {
        collect_string(v, counts);
    }
}

fn collect_circuit_patch_strings(patch: &CircuitPatch, counts: &mut BTreeMap<String, usize>) {
    if let Some(name) = &patch.name {
        collect_string(name, counts);
    }
    if let Some(ops) = &patch.components {
        for op in ops {
            match op {
                ArrayOp::Add(items) => {
                    for comp in items {
                        collect_component_strings(comp, counts);
                    }
                }
                ArrayOp::Modify(patches) => {
                    for patch in patches.iter().flatten() {
                        collect_component_patch_strings(patch, counts);
                    }
                }
                ArrayOp::Equal(_) | ArrayOp::Delete(_) => {}
            }
        }
    }
    if let Some(ops) = &patch.wires {
        for op in ops {
            match op {
                ArrayOp::Add(items) => {
                    for wire in items {
                        collect_wire_strings(wire, counts);
                    }
                }
                ArrayOp::Modify(patches) => {
                    for patch in patches.iter().flatten() {
                        collect_wire_patch_strings(patch, counts);
                    }
                }
                ArrayOp::Equal(_) | ArrayOp::Delete(_) => {}
            }
        }
    }
}

fn collect_document_patch_strings(patch: &DocumentPatch, counts: &mut BTreeMap<String, usize>) {
    if let Some(v) = &patch.name {
        collect_string(v, counts);
    }
    if let Some(v) = &patch.notice {
        collect_string(v, counts);
    }
    if let Some(v) = &patch.settings {
        collect_string(&v.delay_table, counts);
    }
    if let Some(v) = &patch.signature {
        collect_string(&v.algo, counts);
        collect_string(&v.digest, counts);
    }
    if let Some(ops) = &patch.circuits {
        for op in ops {
            match op {
                ArrayOp::Add(items) => {
                    for circuit in items {
                        collect_circuit_strings(circuit, counts);
                    }
                }
                ArrayOp::Modify(patches) => {
                    for patch in patches.iter().flatten() {
                        collect_circuit_patch_strings(patch, counts);
                    }
                }
                ArrayOp::Equal(_) | ArrayOp::Delete(_) => {}
            }
        }
    }
}

fn collect_journal_strings(journal: &HistoryJournal, counts: &mut BTreeMap<String, usize>) {
    collect_document_strings(&journal.base, counts);
    for state in &journal.states {
        collect_string(&state.label, counts);
        if let Some(patch) = &state.patch {
            collect_document_patch_strings(patch, counts);
        }
    }
    for event in &journal.events {
        collect_string(&event.label, counts);
        if let Some(meta) = &event.meta {
            collect_map_strings(meta, counts);
        }
    }
    if let Some(keyframes) = &journal.keyframes {
        for keyframe in keyframes {
            collect_document_strings(&keyframe.document, counts);
        }
    }
    if let Some(metadata) = &journal.metadata {
        collect_map_strings(metadata, counts);
    }
}

struct StringTable {
    strings: Vec<String>,
    index: HashMap<String, usize>,
}

impl StringTable {
    fn build(journal: &HistoryJournal) -> Result<Self, HistoryError> {
        let mut counts = BTreeMap::new();
        collect_journal_strings(journal, &mut counts);
        Self::from_counts(counts)
    }

    fn build_parts(
        base: Option<&Document>,
        states: &[HistoryState],
        events: &[HistoryEvent],
        ext: Option<&Map<String, Json>>,
        documents: &[&Document],
    ) -> Result<Self, HistoryError> {
        let mut counts = BTreeMap::new();
        if let Some(base) = base {
            collect_document_strings(base, &mut counts);
        }
        for state in states {
            collect_string(&state.label, &mut counts);
            if let Some(patch) = &state.patch {
                collect_document_patch_strings(patch, &mut counts);
            }
        }
        for event in events {
            collect_string(&event.label, &mut counts);
            if let Some(meta) = &event.meta {
                collect_map_strings(meta, &mut counts);
            }
        }
        if let Some(ext) = ext {
            collect_map_strings(ext, &mut counts);
        }
        for document in documents {
            collect_document_strings(document, &mut counts);
        }
        Self::from_counts(counts)
    }

    fn from_counts(counts: BTreeMap<String, usize>) -> Result<Self, HistoryError> {
        if counts.len() > MAX_JSON_ITEMS {
            return Err(HistoryError::Format("too many distinct strings".into()));
        }
        let mut entries: Vec<(String, usize)> = counts.into_iter().collect();
        entries.sort_by(|(a, ac), (b, bc)| bc.cmp(ac).then_with(|| a.cmp(b)));
        let strings: Vec<String> = entries.into_iter().map(|(s, _)| s).collect();
        let index = strings
            .iter()
            .enumerate()
            .map(|(i, s)| (s.clone(), i))
            .collect();
        Ok(Self { strings, index })
    }

    fn write(&self, w: &mut Writer) -> Result<(), HistoryError> {
        w.vu(self.strings.len() as u64);
        for s in &self.strings {
            w.str(s)?;
        }
        Ok(())
    }

    fn read(r: &mut Reader<'_>) -> Result<Vec<String>, HistoryError> {
        let n = read_count(r, MAX_JSON_ITEMS, "strings")?;
        let mut strings = Vec::with_capacity(n.min(4096));
        for _ in 0..n {
            strings.push(r.str()?);
        }
        Ok(strings)
    }

    fn ref_of(&self, s: &str) -> Result<u64, HistoryError> {
        self.index
            .get(s)
            .map(|i| *i as u64)
            .ok_or_else(|| HistoryError::Format(format!("string absent from table: {s:?}")))
    }

    fn write_required(&self, w: &mut Writer, s: &str) -> Result<(), HistoryError> {
        w.vu(self.ref_of(s)?);
        Ok(())
    }
}

fn read_string(table: &[String], r: &mut Reader<'_>) -> Result<String, HistoryError> {
    let i = r.vu()? as usize;
    table.get(i).cloned().ok_or_else(|| {
        HistoryError::Format(format!(
            "string index {i} out of range (table has {})",
            table.len()
        ))
    })
}

fn read_count(r: &mut Reader<'_>, max: usize, what: &str) -> Result<usize, HistoryError> {
    let n = usize::try_from(r.vu()?)
        .map_err(|_| HistoryError::Format(format!("{what} count does not fit usize")))?;
    if n > max {
        return Err(HistoryError::Format(format!("too many {what}: {n}")));
    }
    Ok(n)
}

fn write_optional_string(
    table: &StringTable,
    w: &mut Writer,
    s: Option<&str>,
) -> Result<(), HistoryError> {
    match s {
        Some(s) => {
            w.u8(1);
            table.write_required(w, s)?;
        }
        None => w.u8(0),
    }
    Ok(())
}

fn read_optional_string(
    table: &[String],
    r: &mut Reader<'_>,
) -> Result<Option<String>, HistoryError> {
    Ok(if r.u8()? == 0 {
        None
    } else {
        Some(read_string(table, r)?)
    })
}

fn write_id(table: &StringTable, w: &mut Writer, id: &str) -> Result<(), HistoryError> {
    if let Some(n) = component_id_number(id) {
        w.u8(0);
        w.vu(n);
        return Ok(());
    }
    w.u8(1);
    table.write_required(w, id)
}

fn read_id(table: &[String], r: &mut Reader<'_>) -> Result<String, HistoryError> {
    Ok(if r.u8()? == 0 {
        format!("c{}", r.vu()?)
    } else {
        read_string(table, r)?
    })
}

fn write_json_at(
    table: &StringTable,
    w: &mut Writer,
    value: &Json,
    depth: usize,
) -> Result<(), HistoryError> {
    if depth > MAX_JSON_DEPTH {
        return Err(HistoryError::Format(format!(
            "metadata nesting exceeds {MAX_JSON_DEPTH}"
        )));
    }
    match value {
        Json::Null => w.u8(0),
        Json::Bool(false) => w.u8(1),
        Json::Bool(true) => w.u8(2),
        Json::Number(n) => {
            if let Some(i) = n.as_i64() {
                w.u8(3);
                w.sv(i);
            } else if let Some(u) = n.as_u64() {
                w.u8(4);
                w.vu(u);
            } else if let Some(f) = n.as_f64() {
                w.u8(5);
                w.f64(f);
            } else {
                return Err(HistoryError::Format("unsupported JSON number".into()));
            }
        }
        Json::String(s) => {
            if s.len() > MAX_STRING_BYTES {
                return Err(HistoryError::Format("metadata string is too large".into()));
            }
            w.u8(6);
            table.write_required(w, s)?;
        }
        Json::Array(items) => {
            if items.len() > MAX_JSON_ITEMS {
                return Err(HistoryError::Format("metadata array is too large".into()));
            }
            w.u8(7);
            w.vu(items.len() as u64);
            for item in items {
                write_json_at(table, w, item, depth + 1)?;
            }
        }
        Json::Object(map) => write_json_map_at(table, w, map, depth + 1)?,
    }
    Ok(())
}

fn write_json_map(
    table: &StringTable,
    w: &mut Writer,
    map: &Map<String, Json>,
) -> Result<(), HistoryError> {
    let start = w.buf.len();
    write_json_map_at(table, w, map, 1)?;
    if w.buf.len().saturating_sub(start) > MAX_JSON_BYTES {
        return Err(HistoryError::Format("metadata is too large".into()));
    }
    Ok(())
}

fn write_json_map_at(
    table: &StringTable,
    w: &mut Writer,
    map: &Map<String, Json>,
    depth: usize,
) -> Result<(), HistoryError> {
    if depth > MAX_JSON_DEPTH {
        return Err(HistoryError::Format(format!(
            "metadata nesting exceeds {MAX_JSON_DEPTH}"
        )));
    }
    if map.len() > MAX_JSON_ITEMS {
        return Err(HistoryError::Format("metadata object is too large".into()));
    }
    w.u8(8);
    w.vu(map.len() as u64);
    for (key, value) in map {
        if key.len() > MAX_STRING_BYTES {
            return Err(HistoryError::Format("metadata key is too large".into()));
        }
        table.write_required(w, key)?;
        write_json_at(table, w, value, depth + 1)?;
    }
    Ok(())
}

fn read_json(table: &[String], r: &mut Reader<'_>) -> Result<Json, HistoryError> {
    read_json_at(table, r, 0)
}

fn read_json_at(table: &[String], r: &mut Reader<'_>, depth: usize) -> Result<Json, HistoryError> {
    if depth > MAX_JSON_DEPTH {
        return Err(HistoryError::Format(format!(
            "metadata nesting exceeds {MAX_JSON_DEPTH}"
        )));
    }
    Ok(match r.u8()? {
        0 => Json::Null,
        1 => Json::Bool(false),
        2 => Json::Bool(true),
        3 => Json::Number(Number::from(r.sv()?)),
        4 => Json::Number(Number::from(r.vu()?)),
        5 => Json::Number(
            Number::from_f64(r.f64()?)
                .ok_or_else(|| HistoryError::Format("history has a non-finite float".into()))?,
        ),
        6 => Json::String(read_string(table, r)?),
        7 => {
            let n = usize::try_from(r.vu()?)
                .map_err(|_| HistoryError::Format("array length does not fit usize".into()))?;
            if n > MAX_JSON_ITEMS {
                return Err(HistoryError::Format("metadata array is too large".into()));
            }
            let mut items = Vec::with_capacity(n.min(1024));
            for _ in 0..n {
                items.push(read_json_at(table, r, depth + 1)?);
            }
            Json::Array(items)
        }
        8 => {
            let n = usize::try_from(r.vu()?)
                .map_err(|_| HistoryError::Format("object length does not fit usize".into()))?;
            if n > MAX_JSON_ITEMS {
                return Err(HistoryError::Format("metadata object is too large".into()));
            }
            let mut map = Map::new();
            for _ in 0..n {
                let key = read_string(table, r)?;
                map.insert(key, read_json_at(table, r, depth + 1)?);
            }
            Json::Object(map)
        }
        tag => return Err(HistoryError::Format(format!("unknown JSON tag {tag}"))),
    })
}

fn write_rotation(w: &mut Writer, rot: Rotation) {
    w.u8(match rot {
        Rotation::N => 0,
        Rotation::E => 1,
        Rotation::S => 2,
        Rotation::W => 3,
    });
}

fn read_rotation(r: &mut Reader<'_>) -> Result<Rotation, HistoryError> {
    Ok(match r.u8()? {
        0 => Rotation::N,
        1 => Rotation::E,
        2 => Rotation::S,
        3 => Rotation::W,
        v => return Err(HistoryError::Format(format!("invalid rotation {v}"))),
    })
}

fn write_endpoint(
    table: &StringTable,
    w: &mut Writer,
    endpoint: &Endpoint,
) -> Result<(), HistoryError> {
    match endpoint {
        Endpoint::Pin(pin) => {
            w.u8(0);
            write_id(table, w, &pin.comp)?;
            table.write_required(w, &pin.pin)?;
        }
        Endpoint::Join(join) => {
            w.u8(1);
            w.vu(u64::from(join.join.wire));
            w.vu(u64::from(join.join.segment));
        }
        Endpoint::Free(free) => {
            w.u8(2);
            write_coord(w, free.free[0]);
            write_coord(w, free.free[1]);
        }
    }
    Ok(())
}

fn read_endpoint(table: &[String], r: &mut Reader<'_>) -> Result<Endpoint, HistoryError> {
    Ok(match r.u8()? {
        0 => Endpoint::Pin(crate::format::PinEndpoint {
            comp: read_id(table, r)?,
            pin: read_string(table, r)?,
        }),
        1 => Endpoint::Join(crate::format::JoinEndpoint {
            join: crate::format::JoinRef {
                wire: u32::try_from(r.vu()?)
                    .map_err(|_| HistoryError::Format("wire index does not fit u32".into()))?,
                segment: u32::try_from(r.vu()?)
                    .map_err(|_| HistoryError::Format("segment does not fit u32".into()))?,
            },
        }),
        _ => Endpoint::Free(crate::format::FreeEndpoint {
            free: [read_coord(r)?, read_coord(r)?],
        }),
    })
}

fn write_coord(w: &mut Writer, value: f64) {
    if value.fract() == 0.0 && value >= i64::MIN as f64 && value <= i64::MAX as f64 {
        w.u8(0);
        w.sv(value as i64);
    } else {
        w.u8(1);
        w.f64(value);
    }
}

fn read_coord(r: &mut Reader<'_>) -> Result<f64, HistoryError> {
    Ok(if r.u8()? == 0 {
        r.sv()? as f64
    } else {
        r.f64()?
    })
}

fn write_points(w: &mut Writer, points: &[[f64; 2]]) {
    w.vu(points.len() as u64);
    for [x, y] in points {
        write_coord(w, *x);
        write_coord(w, *y);
    }
}

fn read_points(r: &mut Reader<'_>) -> Result<Vec<[f64; 2]>, HistoryError> {
    let n = read_count(r, MAX_DOCUMENT_ITEMS, "points")?;
    let mut points = Vec::with_capacity(n.min(4096));
    for _ in 0..n {
        points.push([read_coord(r)?, read_coord(r)?]);
    }
    Ok(points)
}

fn write_component(
    table: &StringTable,
    w: &mut Writer,
    comp: &Component,
) -> Result<(), HistoryError> {
    write_id(table, w, &comp.id)?;
    table.write_required(w, &comp.type_)?;
    w.sv(i64::from(comp.pos[0]));
    w.sv(i64::from(comp.pos[1]));
    write_rotation(w, comp.rot);
    table.write_required(w, &comp.name)?;
    match comp.name_pos {
        Some(rot) => {
            w.u8(1);
            write_rotation(w, rot);
        }
        None => w.u8(0),
    }
    write_json_map(table, w, &comp.attrs)?;
    Ok(())
}

fn read_component(table: &[String], r: &mut Reader<'_>) -> Result<Component, HistoryError> {
    let id = read_id(table, r)?;
    let type_ = read_string(table, r)?;
    let pos = [
        i32::try_from(r.sv()?)
            .map_err(|_| HistoryError::Format("component x does not fit i32".into()))?,
        i32::try_from(r.sv()?)
            .map_err(|_| HistoryError::Format("component y does not fit i32".into()))?,
    ];
    let rot = read_rotation(r)?;
    let name = read_string(table, r)?;
    let name_pos = if r.u8()? == 0 {
        None
    } else {
        Some(read_rotation(r)?)
    };
    let attrs = match read_json(table, r)? {
        Json::Object(map) => map,
        _ => {
            return Err(HistoryError::Format(
                "component attrs is not an object".into(),
            ))
        }
    };
    Ok(Component {
        id,
        type_,
        pos,
        rot,
        name,
        name_pos,
        attrs,
    })
}

fn write_wire(table: &StringTable, w: &mut Writer, wire: &Wire) -> Result<(), HistoryError> {
    write_endpoint(table, w, &wire.a)?;
    write_endpoint(table, w, &wire.b)?;
    write_points(w, &wire.points);
    let mut mask = 0u8;
    if wire.name.is_some() {
        mask |= 2;
    }
    if !wire.midpoints.is_empty() {
        mask |= 4;
    }
    if wire.flip {
        mask |= 8;
    }
    w.u8(mask);
    if let Some(name) = &wire.name {
        table.write_required(w, name)?;
    }
    if !wire.midpoints.is_empty() {
        write_points(w, &wire.midpoints);
    }
    if wire.flip {
        w.u8(1);
    }
    Ok(())
}

fn read_wire(table: &[String], r: &mut Reader<'_>) -> Result<Wire, HistoryError> {
    let a = read_endpoint(table, r)?;
    let b = read_endpoint(table, r)?;
    let points = read_points(r)?;
    let mask = r.u8()?;
    // Bit 1 was the retired wire colour (docs/format-history.md §7.1). Consume
    // its string so history files written before the field was removed still
    // decode; the value is discarded.
    if mask & 1 != 0 {
        let _ = read_string(table, r)?;
    }
    let name = if mask & 2 != 0 {
        Some(read_string(table, r)?)
    } else {
        None
    };
    let midpoints = if mask & 4 != 0 {
        read_points(r)?
    } else {
        Vec::new()
    };
    let flip = mask & 8 != 0 && r.u8()? != 0;
    Ok(Wire {
        a,
        b,
        points,
        name,
        midpoints,
        flip,
    })
}

fn write_circuit(
    table: &StringTable,
    w: &mut Writer,
    circuit: &Circuit,
) -> Result<(), HistoryError> {
    table.write_required(w, &circuit.name)?;
    w.vu(circuit.components.len() as u64);
    for comp in &circuit.components {
        write_component(table, w, comp)?;
    }
    w.vu(circuit.wires.len() as u64);
    for wire in &circuit.wires {
        write_wire(table, w, wire)?;
    }
    Ok(())
}

fn read_circuit(table: &[String], r: &mut Reader<'_>) -> Result<Circuit, HistoryError> {
    let name = read_string(table, r)?;
    let n_comp = read_count(r, MAX_DOCUMENT_ITEMS, "components")?;
    let mut components = Vec::with_capacity(n_comp.min(16384));
    for _ in 0..n_comp {
        components.push(read_component(table, r)?);
    }
    let n_wire = read_count(r, MAX_DOCUMENT_ITEMS, "wires")?;
    let mut wires = Vec::with_capacity(n_wire.min(16384));
    for _ in 0..n_wire {
        wires.push(read_wire(table, r)?);
    }
    Ok(Circuit {
        name,
        components,
        wires,
    })
}

fn write_document(table: &StringTable, w: &mut Writer, doc: &Document) -> Result<(), HistoryError> {
    table.write_required(w, &doc.name)?;
    table.write_required(w, &doc.notice)?;
    table.write_required(w, &doc.signature.algo)?;
    table.write_required(w, &doc.signature.digest)?;
    w.vu(doc.settings.clock_hz);
    table.write_required(w, &doc.settings.delay_table)?;
    w.vu(doc.circuits.len() as u64);
    for circuit in &doc.circuits {
        write_circuit(table, w, circuit)?;
    }
    Ok(())
}

fn read_document(table: &[String], r: &mut Reader<'_>) -> Result<Document, HistoryError> {
    // Payload v1 does not store the document's own `format`/`version` fields;
    // the enclosing container is authoritative. Decoded documents are always
    // stamped with the current constants so in-memory and on-disk agree.
    let name = read_string(table, r)?;
    let notice = read_string(table, r)?;
    let algo = read_string(table, r)?;
    let digest = read_string(table, r)?;
    let clock_hz = r.vu()?;
    let delay_table = read_string(table, r)?;
    let n = read_count(r, MAX_DOCUMENT_ITEMS, "circuits")?;
    let mut circuits = Vec::with_capacity(n.min(1024));
    for _ in 0..n {
        circuits.push(read_circuit(table, r)?);
    }
    Ok(Document {
        format: FORMAT_NAME.to_string(),
        version: FORMAT_VERSION,
        name,
        notice,
        signature: Signature { algo, digest },
        settings: Settings {
            clock_hz,
            delay_table,
        },
        circuits,
    })
}

fn write_component_patch(
    table: &StringTable,
    w: &mut Writer,
    patch: &ComponentPatch,
) -> Result<(), HistoryError> {
    let mut mask = 0u8;
    if patch.type_.is_some() {
        mask |= 1;
    }
    if patch.pos.is_some() {
        mask |= 2;
    }
    if patch.rot.is_some() {
        mask |= 4;
    }
    if patch.name.is_some() {
        mask |= 8;
    }
    if patch.name_pos.is_some() {
        mask |= 16;
    }
    if patch.attrs.is_some() {
        mask |= 32;
    }
    w.u8(mask);
    if let Some(v) = &patch.type_ {
        table.write_required(w, v)?;
    }
    if let Some(v) = patch.pos {
        w.sv(i64::from(v[0]));
        w.sv(i64::from(v[1]));
    }
    if let Some(v) = patch.rot {
        write_rotation(w, v);
    }
    if let Some(v) = &patch.name {
        table.write_required(w, v)?;
    }
    if let Some(v) = patch.name_pos {
        match v {
            Some(rot) => {
                w.u8(1);
                write_rotation(w, rot);
            }
            None => w.u8(0),
        }
    }
    if let Some(v) = &patch.attrs {
        write_json_map(table, w, v)?;
    }
    Ok(())
}

fn read_component_patch(
    table: &[String],
    r: &mut Reader<'_>,
) -> Result<ComponentPatch, HistoryError> {
    let mask = r.u8()?;
    Ok(ComponentPatch {
        type_: if mask & 1 != 0 {
            Some(read_string(table, r)?)
        } else {
            None
        },
        pos: if mask & 2 != 0 {
            Some([
                i32::try_from(r.sv()?)
                    .map_err(|_| HistoryError::Format("patch x does not fit i32".into()))?,
                i32::try_from(r.sv()?)
                    .map_err(|_| HistoryError::Format("patch y does not fit i32".into()))?,
            ])
        } else {
            None
        },
        rot: if mask & 4 != 0 {
            Some(read_rotation(r)?)
        } else {
            None
        },
        name: if mask & 8 != 0 {
            Some(read_string(table, r)?)
        } else {
            None
        },
        name_pos: if mask & 16 != 0 {
            Some(if r.u8()? == 0 {
                None
            } else {
                Some(read_rotation(r)?)
            })
        } else {
            None
        },
        attrs: if mask & 32 != 0 {
            Some(match read_json(table, r)? {
                Json::Object(map) => map,
                _ => return Err(HistoryError::Format("patch attrs is not an object".into())),
            })
        } else {
            None
        },
    })
}

/// Wire-patch fields in payload-v1 order.
///
/// Both the writer and the reader walk this single table, so the two sides
/// cannot drift apart. `LegacyColor` is bit 8, the retired wire colour
/// (docs/format-history.md §7.1): pre-retirement writers emitted it after
/// `points` and before `name`, readers consume and discard it, and writers
/// never emit it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum WirePatchField {
    A,
    B,
    Points,
    LegacyColor,
    Name,
    Midpoints,
    Flip,
}

const WIRE_PATCH_FIELDS: [WirePatchField; 7] = [
    WirePatchField::A,
    WirePatchField::B,
    WirePatchField::Points,
    WirePatchField::LegacyColor,
    WirePatchField::Name,
    WirePatchField::Midpoints,
    WirePatchField::Flip,
];

impl WirePatchField {
    fn mask(self) -> u8 {
        match self {
            WirePatchField::A => 1,
            WirePatchField::B => 2,
            WirePatchField::Points => 4,
            WirePatchField::LegacyColor => 8,
            WirePatchField::Name => 16,
            WirePatchField::Midpoints => 32,
            WirePatchField::Flip => 64,
        }
    }

    fn present(self, patch: &WirePatch) -> bool {
        match self {
            WirePatchField::A => patch.a.is_some(),
            WirePatchField::B => patch.b.is_some(),
            WirePatchField::Points => patch.points.is_some(),
            WirePatchField::LegacyColor => false,
            WirePatchField::Name => patch.name.is_some(),
            WirePatchField::Midpoints => patch.midpoints.is_some(),
            WirePatchField::Flip => patch.flip.is_some(),
        }
    }

    fn write(
        self,
        table: &StringTable,
        w: &mut Writer,
        patch: &WirePatch,
    ) -> Result<(), HistoryError> {
        match self {
            WirePatchField::A => {
                if let Some(v) = &patch.a {
                    write_endpoint(table, w, v)?;
                }
            }
            WirePatchField::B => {
                if let Some(v) = &patch.b {
                    write_endpoint(table, w, v)?;
                }
            }
            WirePatchField::Points => {
                if let Some(v) = &patch.points {
                    write_points(w, v);
                }
            }
            WirePatchField::LegacyColor => {}
            WirePatchField::Name => {
                if let Some(v) = &patch.name {
                    write_optional_string(table, w, v.as_deref())?;
                }
            }
            WirePatchField::Midpoints => {
                if let Some(v) = &patch.midpoints {
                    write_points(w, v);
                }
            }
            WirePatchField::Flip => {
                if let Some(v) = patch.flip {
                    w.u8(u8::from(v));
                }
            }
        }
        Ok(())
    }

    fn read(
        self,
        table: &[String],
        r: &mut Reader<'_>,
        patch: &mut WirePatch,
    ) -> Result<(), HistoryError> {
        match self {
            WirePatchField::A => patch.a = Some(read_endpoint(table, r)?),
            WirePatchField::B => patch.b = Some(read_endpoint(table, r)?),
            WirePatchField::Points => patch.points = Some(read_points(r)?),
            WirePatchField::LegacyColor => {
                let _ = read_optional_string(table, r)?;
            }
            WirePatchField::Name => patch.name = Some(read_optional_string(table, r)?),
            WirePatchField::Midpoints => patch.midpoints = Some(read_points(r)?),
            WirePatchField::Flip => patch.flip = Some(r.u8()? != 0),
        }
        Ok(())
    }
}

fn write_wire_patch(
    table: &StringTable,
    w: &mut Writer,
    patch: &WirePatch,
) -> Result<(), HistoryError> {
    let mut mask = 0u8;
    for field in WIRE_PATCH_FIELDS {
        if field.present(patch) {
            mask |= field.mask();
        }
    }
    w.u8(mask);
    for field in WIRE_PATCH_FIELDS {
        if field.present(patch) {
            field.write(table, w, patch)?;
        }
    }
    Ok(())
}

fn read_wire_patch(table: &[String], r: &mut Reader<'_>) -> Result<WirePatch, HistoryError> {
    let mask = r.u8()?;
    let mut patch = WirePatch::default();
    for field in WIRE_PATCH_FIELDS {
        if mask & field.mask() != 0 {
            field.read(table, r, &mut patch)?;
        }
    }
    Ok(patch)
}

fn write_array_ops<T, P>(
    table: &StringTable,
    w: &mut Writer,
    ops: &[ArrayOp<T, P>],
    write_item: impl Fn(&StringTable, &mut Writer, &T) -> Result<(), HistoryError>,
    write_patch: impl Fn(&StringTable, &mut Writer, &P) -> Result<(), HistoryError>,
) -> Result<(), HistoryError> {
    w.vu(ops.len() as u64);
    for op in ops {
        match op {
            ArrayOp::Equal(n) => {
                w.u8(0);
                w.vu(*n as u64);
            }
            ArrayOp::Delete(n) => {
                w.u8(1);
                w.vu(*n as u64);
            }
            ArrayOp::Add(items) => {
                w.u8(2);
                w.vu(items.len() as u64);
                for item in items {
                    write_item(table, w, item)?;
                }
            }
            ArrayOp::Modify(patches) => {
                w.u8(3);
                w.vu(patches.len() as u64);
                for patch in patches {
                    match patch {
                        Some(patch) => {
                            w.u8(1);
                            write_patch(table, w, patch)?;
                        }
                        None => w.u8(0),
                    }
                }
            }
        }
    }
    Ok(())
}

fn read_array_ops<T, P>(
    table: &[String],
    r: &mut Reader<'_>,
    read_item: impl Fn(&[String], &mut Reader<'_>) -> Result<T, HistoryError>,
    read_patch: impl Fn(&[String], &mut Reader<'_>) -> Result<P, HistoryError>,
) -> Result<Vec<ArrayOp<T, P>>, HistoryError> {
    let n = read_count(r, MAX_DOCUMENT_ITEMS, "array operations")?;
    let mut ops = Vec::with_capacity(n.min(4096));
    for _ in 0..n {
        match r.u8()? {
            // Bound the skip counts early, before they can drive any slicing or
            // cursor arithmetic. Apply re-checks them against the real source
            // length because the reader does not know that length yet.
            0 => ops.push(ArrayOp::Equal(read_count(
                r,
                MAX_DOCUMENT_ITEMS,
                "equal items",
            )?)),
            1 => ops.push(ArrayOp::Delete(read_count(
                r,
                MAX_DOCUMENT_ITEMS,
                "deleted items",
            )?)),
            2 => {
                let count = read_count(r, MAX_DOCUMENT_ITEMS, "inserted items")?;
                let mut items = Vec::with_capacity(count.min(4096));
                for _ in 0..count {
                    items.push(read_item(table, r)?);
                }
                ops.push(ArrayOp::Add(items));
            }
            3 => {
                let count = read_count(r, MAX_DOCUMENT_ITEMS, "modified items")?;
                let mut patches = Vec::with_capacity(count.min(4096));
                for _ in 0..count {
                    patches.push(if r.u8()? == 0 {
                        None
                    } else {
                        Some(read_patch(table, r)?)
                    });
                }
                ops.push(ArrayOp::Modify(patches));
            }
            tag => return Err(HistoryError::Format(format!("unknown array op {tag}"))),
        }
    }
    Ok(ops)
}

fn write_circuit_patch(
    table: &StringTable,
    w: &mut Writer,
    patch: &CircuitPatch,
) -> Result<(), HistoryError> {
    let mut mask = 0u8;
    if patch.name.is_some() {
        mask |= 1;
    }
    if patch.components.is_some() {
        mask |= 2;
    }
    if patch.wires.is_some() {
        mask |= 4;
    }
    w.u8(mask);
    if let Some(v) = &patch.name {
        table.write_required(w, v)?;
    }
    if let Some(ops) = &patch.components {
        write_array_ops(table, w, ops, write_component, write_component_patch)?;
    }
    if let Some(ops) = &patch.wires {
        write_array_ops(table, w, ops, write_wire, write_wire_patch)?;
    }
    Ok(())
}

fn read_circuit_patch(table: &[String], r: &mut Reader<'_>) -> Result<CircuitPatch, HistoryError> {
    let mask = r.u8()?;
    Ok(CircuitPatch {
        name: if mask & 1 != 0 {
            Some(read_string(table, r)?)
        } else {
            None
        },
        components: if mask & 2 != 0 {
            Some(read_array_ops(
                table,
                r,
                read_component,
                read_component_patch,
            )?)
        } else {
            None
        },
        wires: if mask & 4 != 0 {
            Some(read_array_ops(table, r, read_wire, read_wire_patch)?)
        } else {
            None
        },
    })
}

fn write_document_patch(
    table: &StringTable,
    w: &mut Writer,
    patch: &DocumentPatch,
) -> Result<(), HistoryError> {
    let mut mask = 0u8;
    if patch.name.is_some() {
        mask |= 1;
    }
    if patch.notice.is_some() {
        mask |= 2;
    }
    if patch.settings.is_some() {
        mask |= 4;
    }
    if patch.signature.is_some() {
        mask |= 8;
    }
    if patch.circuits.is_some() {
        mask |= 16;
    }
    w.u8(mask);
    if let Some(v) = &patch.name {
        table.write_required(w, v)?;
    }
    if let Some(v) = &patch.notice {
        table.write_required(w, v)?;
    }
    if let Some(v) = &patch.settings {
        w.vu(v.clock_hz);
        table.write_required(w, &v.delay_table)?;
    }
    if let Some(v) = &patch.signature {
        table.write_required(w, &v.algo)?;
        table.write_required(w, &v.digest)?;
    }
    if let Some(ops) = &patch.circuits {
        write_array_ops(table, w, ops, write_circuit, write_circuit_patch)?;
    }
    Ok(())
}

fn read_document_patch(
    table: &[String],
    r: &mut Reader<'_>,
) -> Result<DocumentPatch, HistoryError> {
    let mask = r.u8()?;
    Ok(DocumentPatch {
        name: if mask & 1 != 0 {
            Some(read_string(table, r)?)
        } else {
            None
        },
        notice: if mask & 2 != 0 {
            Some(read_string(table, r)?)
        } else {
            None
        },
        settings: if mask & 4 != 0 {
            Some(Settings {
                clock_hz: r.vu()?,
                delay_table: read_string(table, r)?,
            })
        } else {
            None
        },
        signature: if mask & 8 != 0 {
            Some(Signature {
                algo: read_string(table, r)?,
                digest: read_string(table, r)?,
            })
        } else {
            None
        },
        circuits: if mask & 16 != 0 {
            Some(read_array_ops(table, r, read_circuit, read_circuit_patch)?)
        } else {
            None
        },
    })
}

fn check_event_meta(meta: &Map<String, Json>) -> Result<(), HistoryError> {
    let len = serde_json::to_vec(meta)?.len();
    if len > MAX_EVENT_META_BYTES {
        return Err(HistoryError::Format(format!(
            "event metadata is too large ({len} bytes)"
        )));
    }
    Ok(())
}

fn write_event_kind(w: &mut Writer, kind: EventKind) {
    w.u8(kind.code());
}

fn read_event_kind(r: &mut Reader<'_>) -> Result<EventKind, HistoryError> {
    Ok(EventKind::from_code(r.u8()?))
}

fn check_payload_version(version: u8) -> Result<(), HistoryError> {
    if version == PAYLOAD_VERSION {
        Ok(())
    } else {
        Err(HistoryError::Format(format!(
            "unsupported history payload version {version} (this build reads v{PAYLOAD_VERSION})"
        )))
    }
}

/// Encode one document (the current snapshot or a keyframe) with its own
/// string table. The payload starts with the schema version so it can be
/// converted independently of the enclosing container.
pub fn encode_document_payload(document: &Document) -> Result<Vec<u8>, HistoryError> {
    let table = StringTable::build_parts(Some(document), &[], &[], None, &[])?;
    let mut w = Writer::new();
    w.u8(PAYLOAD_VERSION);
    table.write(&mut w)?;
    write_document(&table, &mut w, document)?;
    Ok(w.finish())
}

/// Decode a standalone document payload produced by
/// [`encode_document_payload`].
pub fn decode_document_payload(bytes: &[u8]) -> Result<Document, HistoryError> {
    let mut r = Reader::new(bytes);
    check_payload_version(r.u8()?)?;
    let table = StringTable::read(&mut r)?;
    let document = read_document(&table, &mut r)?;
    if !r.at_end() {
        return Err(HistoryError::Format(
            "trailing bytes after document payload".into(),
        ));
    }
    Ok(document)
}

/// Encode one append-only history block.
pub fn encode_history_block(block: &HistoryBlock) -> Result<Vec<u8>, HistoryError> {
    if block.states.len() > MAX_STATES || block.events.len() > MAX_EVENTS {
        return Err(HistoryError::Format("history block is too large".into()));
    }
    for (offset, state) in block.states.iter().enumerate() {
        let expected = block
            .first_state
            .checked_add(offset)
            .ok_or_else(|| HistoryError::Format("history state id overflow".into()))?;
        if state.id != expected {
            return Err(HistoryError::Format(format!(
                "history block state {} is not sequential (expected {expected})",
                state.id
            )));
        }
    }
    let table = StringTable::build_parts(
        block.base.as_ref(),
        &block.states,
        &block.events,
        block.ext.as_ref(),
        &[],
    )?;
    let mut w = Writer::new();
    w.u8(PAYLOAD_VERSION);
    table.write(&mut w)?;
    w.vu(block.first_state as u64);
    match &block.base {
        Some(document) => {
            w.u8(1);
            write_document(&table, &mut w, document)?;
        }
        None => w.u8(0),
    }
    w.vu(block.states.len() as u64);
    let mut state_at = 0i64;
    for state in &block.states {
        w.sv(state.at_ms as i64 - state_at);
        state_at = state.at_ms as i64;
        table.write_required(&mut w, &state.label)?;
        match state.parent {
            Some(parent) => {
                w.u8(1);
                w.vu(parent as u64);
            }
            None => w.u8(0),
        }
        match &state.patch {
            Some(patch) => {
                w.u8(1);
                write_document_patch(&table, &mut w, patch)?;
            }
            None => w.u8(0),
        }
    }
    w.vu(block.events.len() as u64);
    let mut event_at = 0i64;
    for event in &block.events {
        w.vu(u64::from(event.schema));
        w.sv(event.at_ms as i64 - event_at);
        event_at = event.at_ms as i64;
        write_event_kind(&mut w, event.kind);
        table.write_required(&mut w, &event.label)?;
        w.vu(event.state as u64);
        match &event.meta {
            Some(meta) => {
                check_event_meta(meta)?;
                w.u8(1);
                write_json_map(&table, &mut w, meta)?;
            }
            None => w.u8(0),
        }
    }
    match &block.ext {
        Some(ext) => {
            w.u8(1);
            write_json_map(&table, &mut w, ext)?;
        }
        None => w.u8(0),
    }
    Ok(w.finish())
}

/// Decode one append-only history block.
pub fn decode_history_block(bytes: &[u8]) -> Result<HistoryBlock, HistoryError> {
    let mut r = Reader::new(bytes);
    check_payload_version(r.u8()?)?;
    let table = StringTable::read(&mut r)?;
    let first_state = read_count(&mut r, MAX_STATES, "first state id")?;
    let base = if r.u8()? == 0 {
        None
    } else {
        Some(read_document(&table, &mut r)?)
    };
    let state_count = read_count(&mut r, MAX_STATES, "states")?;
    let mut states = Vec::with_capacity(state_count.min(8192));
    let mut state_at = 0i64;
    for offset in 0..state_count {
        let id = first_state
            .checked_add(offset)
            .ok_or_else(|| HistoryError::Format("history state id overflow".into()))?;
        state_at = state_at
            .checked_add(r.sv()?)
            .ok_or_else(|| HistoryError::Format("state timestamp overflow".into()))?;
        let at_ms = state_at as u64;
        let label = read_string(&table, &mut r)?;
        let parent = if r.u8()? == 0 {
            None
        } else {
            Some(read_count(&mut r, MAX_STATES, "parent state")?)
        };
        let patch = if r.u8()? == 0 {
            None
        } else {
            Some(read_document_patch(&table, &mut r)?)
        };
        states.push(HistoryState {
            id,
            at_ms,
            label,
            parent,
            patch,
        });
    }
    let event_count = read_count(&mut r, MAX_EVENTS, "events")?;
    let mut events = Vec::with_capacity(event_count.min(8192));
    let mut event_at = 0i64;
    for _ in 0..event_count {
        let schema = u16::try_from(r.vu()?)
            .map_err(|_| HistoryError::Format("event schema does not fit u16".into()))?;
        event_at = event_at
            .checked_add(r.sv()?)
            .ok_or_else(|| HistoryError::Format("event timestamp overflow".into()))?;
        let at_ms = event_at as u64;
        let kind = read_event_kind(&mut r)?;
        let label = read_string(&table, &mut r)?;
        let state = read_count(&mut r, MAX_STATES, "event state")?;
        let meta = if r.u8()? == 0 {
            None
        } else {
            Some(match read_json(&table, &mut r)? {
                Json::Object(map) => {
                    check_event_meta(&map)?;
                    map
                }
                _ => return Err(HistoryError::Format("event meta is not an object".into())),
            })
        };
        events.push(HistoryEvent {
            schema,
            at_ms,
            kind,
            label,
            state,
            meta,
        });
    }
    let ext = if r.u8()? == 0 {
        None
    } else {
        Some(match read_json(&table, &mut r)? {
            Json::Object(map) => map,
            _ => return Err(HistoryError::Format("block ext is not an object".into())),
        })
    };
    if !r.at_end() {
        return Err(HistoryError::Format(
            "trailing bytes after history block".into(),
        ));
    }
    Ok(HistoryBlock {
        first_state,
        base,
        states,
        events,
        ext,
    })
}

/// Decode a journal payload of any supported version, running the forward
/// converter chain (currently only v1 exists).
pub fn decode_payload(bytes: &[u8]) -> Result<HistoryJournal, HistoryError> {
    let version = *bytes
        .first()
        .ok_or_else(|| HistoryError::Format("empty history payload".into()))?;
    check_payload_version(version)?;
    decode_binary(bytes)
}

/// The payload version inside a whole-journal payload.
pub fn payload_version(bytes: &[u8]) -> Option<u8> {
    bytes.first().copied()
}

/// Encode a journal as the schema-specific binary payload.
pub fn encode_binary(journal: &HistoryJournal) -> Result<Vec<u8>, HistoryError> {
    let table = StringTable::build(journal)?;
    let mut w = Writer::new();
    w.u8(BINARY_VERSION);
    table.write(&mut w)?;
    write_document(&table, &mut w, &journal.base)?;

    w.vu(journal.states.len() as u64);
    let mut at = 0i64;
    for state in &journal.states {
        w.sv(state.at_ms as i64 - at);
        at = state.at_ms as i64;
        table.write_required(&mut w, &state.label)?;
        match state.parent {
            Some(parent) => {
                w.u8(1);
                w.vu(parent as u64);
            }
            None => w.u8(0),
        }
        match &state.patch {
            Some(patch) => {
                w.u8(1);
                write_document_patch(&table, &mut w, patch)?;
            }
            None => w.u8(0),
        }
    }

    w.vu(journal.events.len() as u64);
    let mut event_at = 0i64;
    for event in &journal.events {
        w.sv(event.at_ms as i64 - event_at);
        event_at = event.at_ms as i64;
        w.vu(u64::from(event.schema));
        write_event_kind(&mut w, event.kind);
        table.write_required(&mut w, &event.label)?;
        w.vu(event.state as u64);
        match &event.meta {
            Some(meta) => {
                check_event_meta(meta)?;
                w.u8(1);
                write_json_map(&table, &mut w, meta)?;
            }
            None => w.u8(0),
        }
    }
    w.vu(journal.head as u64);
    match &journal.keyframes {
        Some(keyframes) => {
            w.u8(1);
            w.vu(keyframes.len() as u64);
            for keyframe in keyframes {
                w.vu(keyframe.state as u64);
                write_document(&table, &mut w, &keyframe.document)?;
            }
        }
        None => w.u8(0),
    }
    match &journal.metadata {
        Some(meta) => {
            w.u8(1);
            write_json_map(&table, &mut w, meta)?;
        }
        None => w.u8(0),
    }
    Ok(w.finish())
}

/// Decode a schema-specific binary payload.
pub fn decode_binary(bytes: &[u8]) -> Result<HistoryJournal, HistoryError> {
    let mut r = Reader::new(bytes);
    let version = r.u8()?;
    if version != BINARY_VERSION {
        return Err(HistoryError::Format(format!(
            "unsupported history binary version {version}"
        )));
    }
    let table = StringTable::read(&mut r)?;
    let base = read_document(&table, &mut r)?;

    let state_count = read_count(&mut r, MAX_STATES, "states")?;
    let mut states = Vec::with_capacity(state_count.min(8192));
    let mut at = 0i64;
    for id in 0..state_count {
        at += r.sv()?;
        let label = read_string(&table, &mut r)?;
        let parent = if r.u8()? == 0 {
            None
        } else {
            Some(r.vu()? as usize)
        };
        let patch = if r.u8()? == 0 {
            None
        } else {
            Some(read_document_patch(&table, &mut r)?)
        };
        states.push(HistoryState {
            id,
            at_ms: at as u64,
            label,
            parent,
            patch,
        });
    }

    let event_count = read_count(&mut r, MAX_EVENTS, "events")?;
    let mut events = Vec::with_capacity(event_count.min(8192));
    let mut event_at = 0i64;
    for _ in 0..event_count {
        event_at += r.sv()?;
        let schema = u16::try_from(r.vu()?)
            .map_err(|_| HistoryError::Format("event schema does not fit u16".into()))?;
        let kind = read_event_kind(&mut r)?;
        let label = read_string(&table, &mut r)?;
        let state = r.vu()? as usize;
        let meta = if r.u8()? == 0 {
            None
        } else {
            Some(match read_json(&table, &mut r)? {
                Json::Object(map) => {
                    check_event_meta(&map)?;
                    map
                }
                _ => return Err(HistoryError::Format("event meta is not an object".into())),
            })
        };
        events.push(HistoryEvent {
            schema,
            at_ms: event_at as u64,
            kind,
            label,
            state,
            meta,
        });
    }
    let head = r.vu()? as usize;
    let keyframes = if r.u8()? == 0 {
        None
    } else {
        let n = read_count(&mut r, MAX_STATES, "keyframes")?;
        let mut keyframes = Vec::with_capacity(n.min(1024));
        for _ in 0..n {
            keyframes.push(HistoryKeyframe {
                state: r.vu()? as usize,
                document: read_document(&table, &mut r)?,
            });
        }
        Some(keyframes)
    };
    let metadata = if r.u8()? == 0 {
        None
    } else {
        Some(match read_json(&table, &mut r)? {
            Json::Object(map) => map,
            _ => {
                return Err(HistoryError::Format(
                    "journal metadata is not an object".into(),
                ))
            }
        })
    };
    if !r.at_end() {
        return Err(HistoryError::Format(
            "trailing bytes after history payload".into(),
        ));
    }
    Ok(HistoryJournal {
        base,
        states,
        events,
        head,
        keyframes,
        metadata,
    })
}

/// Compress a journal payload with zstd.
pub fn compress(bytes: &[u8], level: i32) -> Result<Vec<u8>, HistoryError> {
    Ok(zstd::bulk::compress(bytes, level)?)
}

/// Compress a payload using zstd's multi-threaded encoder. `workers == 0`
/// keeps the single-thread path.
pub fn compress_with_workers(
    bytes: &[u8],
    level: i32,
    workers: u32,
) -> Result<Vec<u8>, HistoryError> {
    if workers == 0 {
        return compress(bytes, level);
    }
    let mut encoder = zstd::stream::Encoder::new(Vec::new(), level)?;
    encoder.multithread(workers)?;
    encoder.write_all(bytes)?;
    Ok(encoder.finish()?)
}

/// Decompress a zstd history payload.
pub fn decompress(bytes: &[u8]) -> Result<Vec<u8>, HistoryError> {
    Ok(zstd::stream::decode_all(Cursor::new(bytes))?)
}

/// Encode one self-contained history file: magic, version, raw length, zstd.
pub fn encode_file(journal: &HistoryJournal, level: i32) -> Result<Vec<u8>, HistoryError> {
    encode_file_with_workers(journal, level, 0)
}

/// Like [`encode_file`], but lets zstd use `workers` compression threads.
pub fn encode_file_with_workers(
    journal: &HistoryJournal,
    level: i32,
    workers: u32,
) -> Result<Vec<u8>, HistoryError> {
    let raw = encode_binary(journal)?;
    let compressed = compress_with_workers(&raw, level, workers)?;
    let mut out = Vec::with_capacity(4 + 1 + 8 + compressed.len());
    out.extend_from_slice(FILE_MAGIC);
    out.push(FILE_VERSION);
    out.extend_from_slice(&(raw.len() as u64).to_le_bytes());
    out.extend_from_slice(&compressed);
    Ok(out)
}

/// Decode one self-contained history file.
pub fn decode_file(bytes: &[u8]) -> Result<HistoryJournal, HistoryError> {
    if bytes.len() < 13 || &bytes[..4] != FILE_MAGIC {
        return Err(HistoryError::Format(
            "not a CircuitSim++ history file".into(),
        ));
    }
    if bytes[4] != FILE_VERSION {
        return Err(HistoryError::Format(format!(
            "unsupported history file version {}",
            bytes[4]
        )));
    }
    let mut len = [0u8; 8];
    len.copy_from_slice(&bytes[5..13]);
    let expected = u64::from_le_bytes(len) as usize;
    let raw = decompress(&bytes[13..])?;
    if raw.len() != expected {
        return Err(HistoryError::Format("history file length mismatch".into()));
    }
    decode_binary(&raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::format::{FreeEndpoint, PinEndpoint};

    fn doc() -> Document {
        Document {
            format: FORMAT_NAME.to_string(),
            version: FORMAT_VERSION,
            name: "history-test".into(),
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

    fn component(id: &str, type_: &str, x: i32, y: i32) -> Component {
        Component {
            id: id.into(),
            type_: type_.into(),
            pos: [x, y],
            rot: Rotation::default(),
            name: String::new(),
            name_pos: None,
            attrs: Map::new(),
        }
    }

    fn pin(comp: &str, pin: &str) -> Endpoint {
        Endpoint::Pin(PinEndpoint {
            comp: comp.into(),
            pin: pin.into(),
        })
    }

    #[test]
    fn diff_apply_round_trip() {
        let before = doc();
        let mut after = before.clone();
        after.circuits[0]
            .components
            .push(component("c1", "gate.and", 2, 3));
        after.circuits[0]
            .components
            .push(component("c2", "gate.or", 10, 3));
        after.circuits[0].wires.push(Wire {
            a: pin("c1", "out"),
            b: pin("c2", "in0"),
            points: vec![[5.0, 4.0], [7.5, 4.0], [7.5, 3.0], [10.0, 3.0]],
            name: None,
            midpoints: vec![],
            flip: true,
        });
        let patch = diff_document(&before, &after).expect("diff");
        assert_eq!(apply_document_patch(&before, &patch), after);
    }

    #[test]
    fn diff_array_insert_delete_and_modify() {
        let mut before = doc();
        before.circuits[0].components = vec![
            component("c1", "gate.and", 0, 0),
            component("c2", "gate.or", 10, 0),
            component("c3", "gate.not", 20, 0),
        ];
        let mut after = before.clone();
        after.circuits[0].components.remove(1);
        after.circuits[0].components[1].pos = [17, 4];
        after.circuits[0]
            .components
            .insert(1, component("c4", "gate.xor", 5, 5));
        let patch = diff_document(&before, &after).expect("diff");
        assert_eq!(apply_document_patch(&before, &patch), after);
    }

    #[test]
    fn recorder_undo_redo_sessions_and_keyframes() {
        let base = doc();
        let mut recorder = HistoryRecorder::new(
            base.clone(),
            RecorderOptions {
                at_ms: 0,
                keyframe_every: 2,
                keyframe_gap_ms: 1_000,
                keyframe_max_states: 3,
                keyframe_min_states: 1,
            },
        );
        recorder.session(EventKind::Open, 0);
        let mut a = base.clone();
        a.circuits[0]
            .components
            .push(component("c1", "gate.and", 0, 0));
        recorder.commit(&a, "place", 100).expect("first");
        let mut b = a.clone();
        b.circuits[0]
            .components
            .push(component("c2", "gate.or", 10, 0));
        recorder
            .commit(&b, "place 2", 2_000)
            .expect("break keyframe");
        let mut c = b.clone();
        c.circuits[0].components[0].pos = [3, 4];
        recorder.commit(&c, "move", 2_100).expect("move");
        assert!(recorder.undo("move", 2_200).unwrap());
        assert_eq!(recorder.current(), &b);
        assert!(recorder.redo("move", 2_300).unwrap());
        assert_eq!(recorder.current(), &c);
        recorder.session(EventKind::Close, 2_400);
        assert!(recorder
            .journal()
            .keyframes
            .as_ref()
            .is_some_and(|k| k.iter().any(|frame| frame.state == 2)));
        assert_eq!(reconstruct(recorder.journal(), 2).unwrap(), b);
        assert_eq!(recorder.journal().events.len(), 7);
    }

    #[test]
    fn binary_and_file_round_trip() {
        let base = doc();
        let mut after = base.clone();
        after.name = "renamed".into();
        after.circuits[0]
            .components
            .push(component("c1", "gate.and", 0, 0));
        after.circuits[0].wires.push(Wire {
            a: pin("c1", "out"),
            b: Endpoint::Free(FreeEndpoint { free: [4.5, 2.0] }),
            points: vec![[2.0, 3.0], [4.5, 2.0]],
            name: None,
            midpoints: vec![[3.0, 2.75]],
            flip: false,
        });
        let patch = diff_document(&base, &after).expect("diff");
        let journal = HistoryJournal {
            base: base.clone(),
            states: vec![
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
                    patch: Some(patch.clone()),
                },
            ],
            events: vec![
                HistoryEvent {
                    schema: EVENT_SCHEMA_VERSION,
                    at_ms: 0,
                    kind: EventKind::Open,
                    label: "open".into(),
                    state: 0,
                    meta: None,
                },
                HistoryEvent {
                    schema: EVENT_SCHEMA_VERSION,
                    at_ms: 10,
                    kind: EventKind::Commit,
                    label: "edit".into(),
                    state: 1,
                    meta: None,
                },
                HistoryEvent {
                    schema: EVENT_SCHEMA_VERSION,
                    at_ms: 11,
                    kind: EventKind::Migration,
                    label: "v13 JSON -> history binary v2".into(),
                    state: 1,
                    meta: Some(
                        [(
                            "from".to_string(),
                            Json::String("circuitsim-plus-plus v13 JSON".into()),
                        )]
                        .into_iter()
                        .collect(),
                    ),
                },
            ],
            head: 1,
            keyframes: Some(vec![HistoryKeyframe {
                state: 1,
                document: after.clone(),
            }]),
            metadata: Some(
                [(
                    "ai_notice".to_string(),
                    Json::String("This file carries the standing AI notice.".into()),
                )]
                .into_iter()
                .collect(),
            ),
        };
        let bytes = encode_binary(&journal).expect("encode");
        let decoded = decode_binary(&bytes).expect("decode");
        assert_eq!(decoded, journal);
        assert_eq!(reconstruct(&decoded, 1).expect("reconstruct"), after);

        let file = encode_file(&journal, 3).expect("encode file");
        let decoded_file = decode_file(&file).expect("decode file");
        assert_eq!(decoded_file, journal);
        assert!(file.len() < bytes.len() + 13 || bytes.len() < 1000);
    }

    #[test]
    fn legacy_wire_patch_colour_is_consumed_after_points_and_before_name() {
        // Hand-built payload in the pre-retirement writer order:
        // mask, a, b, points, colour, name, flip.
        let mask = 1u8 | 2 | 4 | 8 | 16 | 64;
        let bytes = vec![
            mask, // a = Free([1, 2])
            2, 0, 2, 0, 4, // b = Free([3, 4])
            2, 0, 6, 0, 8, // points = [[10, 20]]
            1, 0, 20, 0, 40, // retired colour = Some("red"); the value must be discarded
            1, 0, // name = Some("name")
            1, 1, // flip = true
            1,
        ];
        let table = vec!["red".to_string(), "name".to_string()];
        let mut reader = Reader::new(&bytes);
        let patch = read_wire_patch(&table, &mut reader).expect("decode legacy wire patch");
        assert_eq!(
            patch.a,
            Some(Endpoint::Free(FreeEndpoint { free: [1.0, 2.0] }))
        );
        assert_eq!(
            patch.b,
            Some(Endpoint::Free(FreeEndpoint { free: [3.0, 4.0] }))
        );
        assert_eq!(patch.points, Some(vec![[10.0, 20.0]]));
        assert_eq!(patch.name, Some(Some("name".into())));
        assert_eq!(patch.midpoints, None);
        assert_eq!(patch.flip, Some(true));
        assert!(reader.at_end(), "reader consumed the wrong number of bytes");
    }

    #[test]
    fn hostile_array_ops_return_errors_instead_of_panicking() {
        let before = vec![1, 2, 3];
        let equal_past_end = apply_array(&before, &[ArrayOp::<i32, ()>::Equal(4)], |item, _| {
            Ok(*item)
        });
        assert!(equal_past_end.is_err());
        let delete_overflow = apply_array(
            &before,
            &[ArrayOp::<i32, ()>::Delete(usize::MAX)],
            |item, _| Ok(*item),
        );
        assert!(delete_overflow.is_err());
        let modify_past_end = apply_array(
            &before,
            &[ArrayOp::<i32, ()>::Modify(vec![None, None, None, None])],
            |item, _| Ok(*item),
        );
        assert!(modify_past_end.is_err());

        let patch = DocumentPatch {
            circuits: Some(vec![ArrayOp::Delete(usize::MAX)]),
            ..DocumentPatch::default()
        };
        assert!(try_apply_document_patch(&doc(), &patch).is_err());
    }

    #[test]
    fn oversized_strings_fail_encoding_instead_of_writing_unreadable_files() {
        let oversized = "x".repeat(MAX_STRING_BYTES + 1);

        let mut named = doc();
        named.name = oversized.clone();
        assert!(encode_document_payload(&named).is_err());

        let mut named_component = doc();
        let mut comp = component("c1", "gate.and", 0, 0);
        comp.name = oversized.clone();
        named_component.circuits[0].components.push(comp);
        assert!(encode_document_payload(&named_component).is_err());

        let mut long_id = doc();
        long_id.circuits[0]
            .components
            .push(component(&oversized, "gate.and", 0, 0));
        assert!(encode_document_payload(&long_id).is_err());
    }
}
