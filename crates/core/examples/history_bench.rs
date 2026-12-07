//! Rust history-file benchmark/prototype.
//!
//! Builds a realistic-sized document, records 24k state patches, encodes the
//! schema-specific binary, compresses one self-contained file with zstd, and
//! checks the reconstructed head. Run with:
//!
//!     cargo run --release -p csim-core --example history_bench

use std::time::Instant;

use csim_core::format::{
    Circuit, Component, Document, Endpoint, PinEndpoint, Rotation, Settings, Signature, Wire,
    FORMAT_NAME, FORMAT_VERSION,
};
use csim_core::history::{
    decode_binary, decode_file, diff_document, encode_binary, encode_file,
    encode_file_with_workers, reconstruct, HistoryEvent, HistoryJournal, HistoryKeyframe,
    HistoryState, DEFAULT_ZSTD_LEVEL,
};

fn component(i: usize) -> Component {
    Component {
        id: format!("c{i}"),
        type_: if i.is_multiple_of(7) {
            "gate.or".into()
        } else {
            "gate.and".into()
        },
        pos: [((i * 7) % 70) as i32, ((i * 11) % 50) as i32],
        rot: Rotation::E,
        name: if i.is_multiple_of(13) {
            format!("n{i}")
        } else {
            String::new()
        },
        name_pos: None,
        attrs: Default::default(),
    }
}

fn wire(i: usize) -> Wire {
    Wire {
        a: Endpoint::Pin(PinEndpoint {
            comp: format!("c{}", i + 1),
            pin: "out".into(),
        }),
        b: Endpoint::Pin(PinEndpoint {
            comp: format!("c{}", i + 2),
            pin: "in0".into(),
        }),
        points: vec![
            [(i % 70) as f64, (i % 50) as f64],
            [(i % 70) as f64 + 0.5, (i % 50) as f64],
        ],
        color: None,
        name: None,
        midpoints: vec![],
        flip: false,
    }
}

fn main() {
    let steps = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(24_000usize);
    let components = (1..=800).map(component).collect();
    let wires = (0..663).map(wire).collect();
    let base = Document {
        format: FORMAT_NAME.to_string(),
        version: FORMAT_VERSION,
        name: "bench".into(),
        notice: "history benchmark".into(),
        signature: Signature::default(),
        settings: Settings {
            clock_hz: 1,
            delay_table: "mips-r2000-2um-v1".into(),
        },
        circuits: vec![Circuit {
            name: "main".into(),
            components,
            wires,
        }],
    };

    let mut journal = HistoryJournal {
        base: base.clone(),
        states: vec![HistoryState {
            id: 0,
            at_ms: 0,
            label: "initial".into(),
            parent: None,
            patch: None,
        }],
        events: vec![HistoryEvent {
            schema: csim_core::history::EVENT_SCHEMA_VERSION,
            at_ms: 0,
            kind: csim_core::history::EventKind::Open,
            label: "open".into(),
            state: 0,
            meta: None,
        }],
        head: 0,
        keyframes: Some(Vec::new()),
        metadata: None,
    };

    let mut current = base;
    let mut rng = 0x1234_5678u64;
    let start = Instant::now();
    let mut diff_ms = 0.0;
    for step in 1..=steps {
        let mut next = current.clone();
        let n_comp = next.circuits[0].components.len();
        for _ in 0..3 {
            rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1);
            let i = (rng as usize) % n_comp;
            let dx = ((rng >> 17) % 7) as i32 - 3;
            let dy = ((rng >> 31) % 7) as i32 - 3;
            next.circuits[0].components[i].pos[0] += dx;
            next.circuits[0].components[i].pos[1] += dy;
        }
        let before = Instant::now();
        let Some(patch) = diff_document(&current, &next) else {
            continue;
        };
        diff_ms += before.elapsed().as_secs_f64() * 1000.0;
        let id = journal.states.len();
        journal.states.push(HistoryState {
            id,
            at_ms: (step as u64) * 1_000,
            label: format!("move {step}"),
            parent: Some(journal.head),
            patch: Some(patch),
        });
        if id.is_multiple_of(250) {
            journal.keyframes.as_mut().unwrap().push(HistoryKeyframe {
                state: id,
                document: next.clone(),
            });
        }
        journal.head = id;
        current = next;
    }
    let record_ms = start.elapsed().as_secs_f64() * 1000.0;

    let json_start = Instant::now();
    let json = serde_json::to_vec(&journal).expect("encode JSON");
    let json_encode_ms = json_start.elapsed().as_secs_f64() * 1000.0;
    let json_parse_start = Instant::now();
    let _parsed: HistoryJournal = serde_json::from_slice(&json).expect("parse JSON");
    let json_parse_ms = json_parse_start.elapsed().as_secs_f64() * 1000.0;

    let encode_start = Instant::now();
    let raw = encode_binary(&journal).expect("encode binary");
    let encode_ms = encode_start.elapsed().as_secs_f64() * 1000.0;
    let binary_decode_start = Instant::now();
    let _decoded_binary = decode_binary(&raw).expect("decode binary");
    let binary_decode_ms = binary_decode_start.elapsed().as_secs_f64() * 1000.0;
    let compress_start = Instant::now();
    let file = encode_file(&journal, DEFAULT_ZSTD_LEVEL).expect("encode file");
    let compress_ms = compress_start.elapsed().as_secs_f64() * 1000.0;
    let workers = std::thread::available_parallelism()
        .map(|n| u32::try_from(n.get()).unwrap_or(4))
        .unwrap_or(4)
        .min(4);
    let file_mt_start = Instant::now();
    let file_mt =
        encode_file_with_workers(&journal, DEFAULT_ZSTD_LEVEL, workers).expect("encode file mt");
    let file_mt_ms = file_mt_start.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(decode_file(&file_mt).expect("decode mt").head, journal.head);
    let decode_start = Instant::now();
    let decoded = decode_file(&file).expect("decode file");
    let decode_ms = decode_start.elapsed().as_secs_f64() * 1000.0;
    let head = reconstruct(&decoded, decoded.head).expect("reconstruct");
    assert_eq!(head, current);

    println!(
        "states={} record={:.0}ms diff={:.2}ms/state json={:.2}MiB raw={:.2}MiB file={:.3}MiB json_enc={:.0}ms json_parse={:.0}ms binary_enc={:.0}ms binary_dec={:.0}ms file_enc={:.0}ms file_mt={:.0}ms file_dec={:.0}ms",
        journal.states.len(),
        record_ms,
        diff_ms / journal.states.len() as f64,
        json.len() as f64 / (1024.0 * 1024.0),
        raw.len() as f64 / (1024.0 * 1024.0),
        file.len() as f64 / (1024.0 * 1024.0),
        json_encode_ms,
        json_parse_ms,
        encode_ms,
        binary_decode_ms,
        compress_ms,
        file_mt_ms,
        decode_ms,
    );
}
