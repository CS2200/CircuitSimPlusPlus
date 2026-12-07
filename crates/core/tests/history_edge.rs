//! Exhaustive synthetic edge cases for the history journal.
//!
//! These deliberately exercise the “stupid stuff”: empty journals, canonical
//! and non-canonical ids, duplicate endpoints, fractional geometry, deep JSON
//! attrs, large arrays that hit the LCS fallback, all event kinds, keyframe
//! boundaries, and corrupt/truncated files.

use serde_json::{json, Map, Value as Json};

use csim_core::format::{
    Circuit, Component, Document, Endpoint, FreeEndpoint, JoinEndpoint, JoinRef, PinEndpoint,
    Rotation, Settings, Signature, Wire, FORMAT_NAME, FORMAT_VERSION,
};
use csim_core::history::{
    apply_document_patch, decode_binary, decode_file, diff_document, encode_binary, encode_file,
    reconstruct, EventKind, HistoryEvent, HistoryJournal, HistoryKeyframe, HistoryRecorder,
    HistoryState, RecorderOptions, DEFAULT_ZSTD_LEVEL,
};

fn doc() -> Document {
    Document {
        format: FORMAT_NAME.to_string(),
        version: FORMAT_VERSION,
        name: "edge".into(),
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

fn comp(id: impl Into<String>, type_: &str, x: i32, y: i32) -> Component {
    Component {
        id: id.into(),
        type_: type_.into(),
        pos: [x, y],
        rot: Rotation::E,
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

fn wire(a: Endpoint, b: Endpoint) -> Wire {
    Wire {
        a,
        b,
        points: vec![[0.0, 0.0], [1.0, 0.0]],
        color: None,
        name: None,
        midpoints: vec![],
        flip: false,
    }
}

fn journal(base: Document) -> HistoryJournal {
    HistoryJournal {
        base: base.clone(),
        states: vec![HistoryState {
            id: 0,
            at_ms: 0,
            label: "initial".into(),
            parent: None,
            patch: None,
        }],
        events: vec![],
        head: 0,
        keyframes: None,
        metadata: None,
    }
}

fn round_trip(journal: &HistoryJournal) -> HistoryJournal {
    let bytes = encode_binary(journal).expect("encode binary");
    let decoded = decode_binary(&bytes).expect("decode binary");
    assert_eq!(&decoded, journal);
    let file = encode_file(journal, DEFAULT_ZSTD_LEVEL).expect("encode file");
    let decoded_file = decode_file(&file).expect("decode file");
    assert_eq!(&decoded_file, journal);
    decoded
}

#[test]
fn empty_journal_and_file_round_trip() {
    let base = doc();
    let mut j = journal(base);
    round_trip(&j);
    j.keyframes = Some(Vec::new());
    j.metadata = Some(Map::new());
    round_trip(&j);
}

#[test]
fn deep_metadata_and_every_event_kind_round_trip() {
    let base = doc();
    let mut j = journal(base);
    j.metadata = Some(
        [
            (
                "ai.notice".to_string(),
                Json::String("tutor, not ghostwriter".into()),
            ),
            (
                "nested".to_string(),
                json!({
                    "unicode": "🚀 λ \u{0000}",
                    "null": null,
                    "bools": [true, false],
                    "numbers": [0, -1, 2.5, u64::MAX, i64::MIN],
                }),
            ),
        ]
        .into_iter()
        .collect(),
    );
    j.events = vec![
        ("open", EventKind::Open, 0),
        ("commit", EventKind::Commit, 1),
        ("undo", EventKind::Undo, 2),
        ("redo", EventKind::Redo, 3),
        ("close", EventKind::Close, 4),
        ("migration", EventKind::Migration, 5),
    ]
    .into_iter()
    .map(|(label, kind, at)| HistoryEvent {
        schema: csim_core::history::EVENT_SCHEMA_VERSION,
        at_ms: at,
        kind,
        label: label.into(),
        state: 0,
        meta: Some(
            [("event".to_string(), Json::String(label.into()))]
                .into_iter()
                .collect(),
        ),
    })
    .collect();
    round_trip(&j);
}

#[test]
fn no_op_commit_and_empty_undo_redo_are_silent() {
    let base = doc();
    let mut r = HistoryRecorder::new(base.clone(), RecorderOptions::default());
    assert_eq!(r.commit(&base, "nothing", 1), None);
    assert_eq!(r.journal().states.len(), 1);
    assert!(!r.undo("undo", 2).unwrap());
    assert!(!r.redo("redo", 3).unwrap());
    r.session(EventKind::Open, 4);
    assert_eq!(r.journal().events.len(), 1);
}

#[test]
fn redo_branch_is_cleared_by_a_new_commit_but_old_state_survives() {
    let base = doc();
    let mut r = HistoryRecorder::new(base.clone(), RecorderOptions::default());
    let mut a = base.clone();
    a.name = "a".into();
    r.commit(&a, "a", 1).unwrap();
    let mut b = a.clone();
    b.name = "b".into();
    r.commit(&b, "b", 2).unwrap();
    assert!(r.undo("undo b", 3).unwrap());
    assert_eq!(r.current(), &a);
    let mut c = a.clone();
    c.name = "c".into();
    r.commit(&c, "c", 4).unwrap();
    assert!(!r.redo("redo", 5).unwrap());
    assert_eq!(r.journal().states.len(), 4);
    assert_eq!(reconstruct(r.journal(), 2).unwrap(), b);
    assert_eq!(r.current(), &c);
}

#[test]
fn keyframe_boundaries_and_branch_reconstruction() {
    let base = doc();
    let mut r = HistoryRecorder::new(
        base.clone(),
        RecorderOptions {
            at_ms: 0,
            keyframe_every: 1,
            keyframe_gap_ms: 1_000,
            keyframe_max_states: 1,
            keyframe_min_states: 1,
        },
    );
    for i in 1..=5 {
        let mut d = base.clone();
        d.name = format!("n{i}");
        r.commit(&d, format!("step {i}"), i as u64 * 100).unwrap();
    }
    let keyframes = r.journal().keyframes.as_ref().unwrap();
    assert_eq!(keyframes.len(), 5);
    assert!(keyframes.iter().any(|k| k.state == 1));
    assert!(keyframes.iter().any(|k| k.state == 5));
    let mut d = base.clone();
    d.notice = "branch".into();
    r.commit(&d, "branch", 1_000).unwrap();
    assert!(r.undo("undo branch", 1_001).unwrap());
    assert_eq!(r.current().notice, "notice");
}

#[test]
fn all_document_fields_and_multi_circuit_changes_round_trip() {
    let before = doc();
    let mut after = before.clone();
    after.name = "renamed".into();
    after.notice = "different".into();
    after.settings.clock_hz = 42;
    after.settings.delay_table = "other".into();
    after.signature = Signature {
        algo: "test".into(),
        digest: "deadbeef".into(),
    };
    after.circuits.push(Circuit {
        name: "sub1".into(),
        components: vec![comp("c1", "gate.and", 1, 2)],
        wires: vec![],
    });
    after.circuits[0]
        .components
        .push(comp("c9", "gate.or", 8, 9));
    after.circuits[0]
        .wires
        .push(wire(pin("c9", "out"), pin("c9", "in0")));
    let patch = diff_document(&before, &after).expect("diff");
    assert_eq!(apply_document_patch(&before, &patch), after);
    let mut j = journal(before);
    j.states.push(HistoryState {
        id: 1,
        at_ms: 1,
        label: "everything".into(),
        parent: Some(0),
        patch: Some(patch),
    });
    j.head = 1;
    j.keyframes = Some(vec![HistoryKeyframe {
        state: 1,
        document: after.clone(),
    }]);
    round_trip(&j);
    assert_eq!(reconstruct(&j, 1).unwrap(), after);
}

#[test]
fn array_reorder_duplicate_wires_and_component_ids_round_trip() {
    let mut before = doc();
    before.circuits[0].components = vec![
        comp("c1", "gate.and", 0, 0),
        comp("c2", "gate.or", 10, 0),
        comp("c3", "gate.not", 20, 0),
    ];
    before.circuits[0].wires = vec![
        wire(pin("c1", "out"), pin("c2", "in0")),
        wire(pin("c2", "out"), pin("c3", "in0")),
        wire(pin("c1", "out"), pin("c2", "in0")), // duplicate endpoints
    ];
    let mut after = before.clone();
    after.circuits[0].components.reverse();
    after.circuits[0].wires.reverse();
    after.circuits[0]
        .components
        .push(comp("custom", "gate.xor", 4, 5));
    after.circuits[0]
        .components
        .push(comp("c01", "gate.xor", 6, 7));
    after.circuits[0]
        .components
        .push(comp("", "gate.not", 8, 9));
    let patch = diff_document(&before, &after).expect("diff");
    assert_eq!(apply_document_patch(&before, &patch), after);
    round_trip(&{
        let mut j = journal(before);
        j.states.push(HistoryState {
            id: 1,
            at_ms: 1,
            label: "reorder".into(),
            parent: Some(0),
            patch: Some(patch),
        });
        j.head = 1;
        j
    });
}

#[test]
fn wire_endpoints_deltas_and_deep_attrs_round_trip() {
    let mut before = doc();
    before.circuits[0].components.push(Component {
        attrs: json!({
            "nested": {"array": [1, 2.5, null, true, false]},
            "big_u64": u64::MAX,
            "min_i64": i64::MIN,
            "emoji": "🧪",
        })
        .as_object()
        .unwrap()
        .clone(),
        ..comp("c1", "mem.ram", -4, -5)
    });
    let mut after = before.clone();
    after.circuits[0].wires = vec![
        Wire {
            a: pin("c1", "dout"),
            b: Endpoint::Free(FreeEndpoint { free: [-2.5, 7.25] }),
            points: vec![[0.0, 0.0], [-2.5, 7.25]],
            color: Some("#123456".into()),
            name: Some("old-name".into()),
            midpoints: vec![[-1.0, 3.5]],
            flip: true,
        },
        Wire {
            a: Endpoint::Join(JoinEndpoint {
                join: JoinRef {
                    wire: 0,
                    segment: 0,
                },
            }),
            b: pin("c1", "addr"),
            points: vec![[0.0, 0.0], [1.0, 1.0]],
            color: None,
            name: None,
            midpoints: vec![],
            flip: false,
        },
    ];
    let patch = diff_document(&before, &after).expect("diff");
    assert_eq!(apply_document_patch(&before, &patch), after);
    let mut j = journal(before);
    j.states.push(HistoryState {
        id: 1,
        at_ms: 1,
        label: "wire stuff".into(),
        parent: Some(0),
        patch: Some(patch),
    });
    j.head = 1;
    round_trip(&j);
}

#[test]
fn large_array_diff_hits_fallback_and_still_round_trips() {
    let mut before = doc();
    before.circuits[0].components = (0..1_200)
        .map(|i| comp(format!("c{i}"), "gate.and", i % 70, i % 50))
        .collect();
    before.circuits[0].wires = (0..500)
        .map(|i| {
            wire(
                pin(&format!("c{i}"), "out"),
                pin(&format!("c{}", i + 1), "in0"),
            )
        })
        .collect();
    let mut after = before.clone();
    // Far-apart edits; the middle is too large for the LCS table cap.
    after.circuits[0].components[0].pos = [99, 99];
    after.circuits[0].components[600].pos = [98, 98];
    after.circuits[0].components.pop();
    after.circuits[0].wires.swap(0, 499);
    let patch = diff_document(&before, &after).expect("diff");
    assert_eq!(apply_document_patch(&before, &patch), after);
}

#[test]
fn corrupt_and_truncated_binary_files_are_rejected() {
    let base = doc();
    let mut j = journal(base);
    j.metadata = Some([("ai".to_string(), json!("notice"))].into_iter().collect());
    let bytes = encode_binary(&j).expect("encode");
    for cut in 0..bytes.len() {
        assert!(
            decode_binary(&bytes[..cut]).is_err(),
            "prefix {cut} unexpectedly decoded"
        );
    }
    let mut bad_version = bytes.clone();
    bad_version[0] = 255;
    assert!(decode_binary(&bad_version).is_err());

    let file = encode_file(&j, 3).expect("file");
    assert!(decode_file(&file[..0]).is_err());
    assert!(decode_file(&file[..12]).is_err());
    let mut bad_magic = file.clone();
    bad_magic[0] = b'X';
    assert!(decode_file(&bad_magic).is_err());
    let mut bad_container_version = file.clone();
    bad_container_version[4] = 99;
    assert!(decode_file(&bad_container_version).is_err());
    let mut bad_length = file.clone();
    bad_length[5] = bad_length[5].wrapping_add(1);
    assert!(decode_file(&bad_length).is_err());
}

#[test]
fn json_debug_round_trip_includes_metadata_and_events() {
    let base = doc();
    let mut j = journal(base);
    j.metadata = Some(
        [("debug".to_string(), json!({"deep": [1, {"x": true}]}))]
            .into_iter()
            .collect(),
    );
    j.events.push(HistoryEvent {
        schema: csim_core::history::EVENT_SCHEMA_VERSION,
        at_ms: 7,
        kind: EventKind::Migration,
        label: "json -> binary".into(),
        state: 0,
        meta: Some([("from".to_string(), json!("v13"))].into_iter().collect()),
    });
    let text = serde_json::to_vec(&j).expect("json encode");
    let parsed: HistoryJournal = serde_json::from_slice(&text).expect("json decode");
    assert_eq!(parsed, j);
}

#[test]
fn reconstruct_base_and_rejects_parent_cycles() {
    let base = doc();
    let mut j = journal(base.clone());
    assert_eq!(reconstruct(&j, 0).unwrap(), base);
    let mut changed = base.clone();
    changed.name = "changed".into();
    let patch = diff_document(&base, &changed).expect("diff");
    j.states.push(HistoryState {
        id: 1,
        at_ms: 1,
        label: "cycle".into(),
        parent: Some(1),
        patch: Some(patch),
    });
    assert!(reconstruct(&j, 1).is_err());
}

#[test]
fn reconstruct_rejects_missing_state_and_patchless_non_base() {
    let base = doc();
    let mut j = journal(base);
    assert!(reconstruct(&j, 1).is_err());
    j.states.push(HistoryState {
        id: 1,
        at_ms: 1,
        label: "broken".into(),
        parent: Some(0),
        patch: None,
    });
    assert!(reconstruct(&j, 1).is_err());
}
