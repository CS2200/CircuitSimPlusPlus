//! Measure append/open cost of the production history container.
//!
//! `cargo run --release -p csim-core --example history_append_bench -- 100000 1000`
//! builds a synthetic file with N states, then appends M states one save at a
//! time. Existing block bytes must remain a prefix; the report prints create,
//! open, per-append, verify and final sizes.

use std::time::Instant;

use csim_core::format::{
    Circuit, Component, Document, Rotation, Settings, Signature, FORMAT_NAME, FORMAT_VERSION,
};
use csim_core::history_file::{FileOptions, HistoryFileImage};

fn doc(name: &str) -> Document {
    Document {
        format: FORMAT_NAME.to_string(),
        version: FORMAT_VERSION,
        name: name.into(),
        notice: "bench".into(),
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

fn comp(i: usize) -> Component {
    Component {
        id: format!("c{i}"),
        type_: "gate.and".into(),
        pos: [(i % 200) as i32, (i / 200) as i32],
        rot: Rotation::E,
        name: String::new(),
        name_pos: None,
        attrs: serde_json::Map::new(),
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let states: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(100_000);
    let appends: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(1_000);
    let path = std::env::temp_dir().join(format!(
        "csim-history-append-bench-{}.csx",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&path);

    let mut document = doc("bench");
    for i in 0..200 {
        document.circuits[0].components.push(comp(i));
    }
    let started = Instant::now();
    let mut image = HistoryFileImage::from_document(document.clone(), FileOptions::default());
    // Edit the last part: the diff prefix covers the other 199 parts, so this
    // measures save/append cost rather than the schema diff.
    for i in 1..states {
        document.circuits[0].components[199].pos = [i as i32 % 500, 199];
        image
            .commit(&document, format!("step {i}"), i as u64)
            .unwrap();
    }
    image.save_to_path(&path, false, states as u64).unwrap();
    let create = started.elapsed();

    let started = Instant::now();
    let mut opened = HistoryFileImage::open_path(&path).unwrap();
    let open = started.elapsed();
    let before = opened.bytes().to_vec();

    let mut total_append = std::time::Duration::ZERO;
    let mut worst_append = std::time::Duration::ZERO;
    for i in states..states + appends {
        document.circuits[0].components[199].pos = [i as i32 % 500, 199];
        opened
            .commit(&document, format!("step {i}"), i as u64)
            .unwrap();
        let started = Instant::now();
        opened.save_to_path(&path, true, i as u64).unwrap();
        let elapsed = started.elapsed();
        total_append += elapsed;
        worst_append = worst_append.max(elapsed);
    }
    let prefix_kept = opened.bytes().starts_with(&before);

    let verify_started = Instant::now();
    let report = opened.verify();
    let verify = verify_started.elapsed();
    let final_len = opened.bytes().len();

    println!("states={states} appends={appends}");
    println!("create={:?} open={:?}", create, open);
    println!(
        "append avg={:?} worst={:?}",
        total_append / appends.max(1) as u32,
        worst_append
    );
    println!(
        "verify={:?} ok={} errors={:?}",
        verify, report.ok, report.errors
    );
    println!("old_prefix_kept={prefix_kept} bytes={final_len}");
    let _ = std::fs::remove_file(&path);
}
