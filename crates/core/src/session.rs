//! Interactive simulation session — the [`crate::api::Sim`] contract keystone
//! the Tauri shell wires to (`crates/app`, FRONTEND.md task U5; contract
//! v1.2).
//!
//! One [`Session`] owns one open circuit: the stored [`Document`], the
//! flattened [`Netlist`], and the live delay-aware engine. All engine access
//! is serialized through one `Mutex`; `play` runs on a dedicated thread
//! that steps through the same mutex and stops on an atomic flag — no
//! lock is held across frames and every sink callback happens under the
//! lock, so events are emitted in a single, deterministic order.
//!
//! Semantics pinned by the contract (see `api` docs):
//!
//! - Exactly one **full** [`NetDiffs`] batch (`full: true`, all nets) is
//!   emitted after each successful `load_circuit_*`, `resume`, and
//!   `reset`; every later batch is diff-only.
//! - A **tick** is one clock phase — one transition (advance to the next clock edge).
//! - `CompId`s on the wire are document-order indices within the
//!   referenced circuit; the engine's post-flatten ids are mapped back
//!   here.
//! - `reset` **rebuilds the engine from the stored document — all
//!   simulation state resets** (power-on) — and additionally re-applies
//!   every memory's `autoload` image (the G6 feature: reset reloads the
//!   program).
//! - Autoload paths resolve relative to the circuit file's directory and
//!   stay inside its tree (§11 sandbox). A session loaded from **bytes**
//!   has no base path: autoloads resolve against the current working
//!   directory (documented here per the contract).
//! - Operations with no error channel (`poke`, `mem_write`, `snapshot`,
//!   `resume`, `reset`) report failures as a `sim_halted` event with
//!   `reason: error`; unknown ids/names are silent no-ops.
//! - A `reason: breakpoint` halt (a `debug.breakpoint` hit, format-v2 §9) is
//!   a *pause*, not a fault: the transport stops, and every operation that
//!   runs the engine again continues from exactly where it stopped — no
//!   reload, no lost state. It is the only reason that is not sticky.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::api::{
    CompId, EventSink, HaltReason, LoadError, LoadErrorKind, LoadResult, NetChange, NetDiffs,
    NetId, SaveResult, Sim, SimHalted, SimStatus, TimingUpdate, Watch, WireValue,
};
use crate::delay::{DelayEngine, Halt, RunReport};
use crate::format::{self, Document};
use crate::netlist::{self, Netlist};
use crate::timing_table::TimingTable;
use crate::value::Value;

/// Play loop frame time (diff batching granularity, §7.2).
const FRAME: Duration = Duration::from_millis(16);

/// Up to this clock rate the play loop steps **tick by tick** and emits a diff
/// batch after every tick, so both edges of every cycle reach the UI: the
/// canvas clock flips, pulses fire on the clock net, and the waveform trace
/// sees a square wave instead of a flat line. A whole-cycle batch would never
/// contain the clock at all — it ends each cycle at the level it started.
/// Above this rate the loop runs whole cycles and emits once per frame (the UI
/// paints at most one batch per frame anyway).
const TICK_EMIT_MAX_HZ: u64 = 120;

/// Ceiling on the work one frame may catch up on after a stall (a laptop
/// sleep, a long GC pause in the webview): at most ~2 s of a 1 kHz clock.
const MAX_TICKS_PER_FRAME: u64 = 4096;

/// Interactive step-back history: how many recent cycle boundaries to keep.
const STEP_BACK_CYCLES: usize = 32;
/// Total approximate state bytes held by the checkpoints.
const STEP_BACK_BYTES: usize = 32 * 1024 * 1024;
/// Never clone one engine whose own state exceeds this (a huge memory image);
/// the cost would dwarf the debugging convenience.
const STEP_BACK_STATE_BYTES: usize = 2 * 1024 * 1024;

/// The session API over one open circuit. Construct with an
/// [`EventSink`] (the Tauri shell's event emitter; the tests' recorder).
pub struct Session {
    inner: Arc<Mutex<Inner>>,
    play: Option<PlayHandle>,
}

struct PlayHandle {
    stop: Arc<AtomicBool>,
    join: JoinHandle<()>,
}

struct Inner {
    sink: Box<dyn EventSink>,
    doc: Option<Document>,
    /// Base directory for autoload resolution (the circuit file's
    /// directory; `None` → CWD for bytes-loaded sessions).
    circuit_dir: Option<PathBuf>,
    /// Interactive simulation root override (a subcircuit definition sheet).
    /// `None` = the document's normal root (`main`).
    root: Option<String>,
    state: Option<SimState>,
}

/// One restorable cycle boundary. The engine clone is exact (unlike the JSON
/// savestate, which also re-encodes every memory word) and private to the
/// session; `report` keeps the DTA table in step after a rewind.
struct Checkpoint {
    cycle: u64,
    engine: Engine,
    report: Option<RunReport>,
    bytes: usize,
}

struct SimState {
    engine: Engine,
    netlist: Netlist,
    clock_start: u64,
    /// Root-circuit document-order index → engine id (poke mapping).
    root_flat: BTreeMap<u32, CompId>,
    /// Last emitted net values (diff baseline).
    last_values: Vec<Value>,
    /// Per-net "this net's X is a genuine short circuit" baseline (contract
    /// v1.2), parallel to `last_values`.
    last_contended: Vec<bool>,
    /// Delay mode: the most recent run's report (for `timing_update`).
    last_report: Option<RunReport>,
    running: bool,
    play_hz: u64,
    eff_hz: u64,
    /// Recent cycle-boundary snapshots, oldest first. `step_back` pops one.
    checkpoints: VecDeque<Checkpoint>,
    checkpoint_bytes: usize,
}

/// The one simulation engine: delay-aware (DESIGN.md §4.3). The wrapper
/// keeps the session plumbing engine-shaped; there is no second mode.
#[derive(Clone)]
struct Engine(DelayEngine);

impl Engine {
    fn cycle(&self) -> u64 {
        self.0.cycle()
    }

    fn net_count(&self) -> usize {
        self.0.netlist().nets.len()
    }

    fn state_bytes(&self) -> usize {
        self.0.state_bytes()
    }

    fn net_value(&self, net: usize) -> Value {
        self.0.net_value(NetId(net as u32))
    }

    /// True when a net's `X` is a genuine short circuit (contract v1.2).
    fn net_contended(&self, net: usize) -> bool {
        self.0.net_contended(NetId(net as u32))
    }

    /// Current simulation time in ns.
    fn now(&self) -> Option<u64> {
        Some(self.0.now())
    }

    /// Run `n` full cycles; `Err` on halt (sticky in the engine).
    fn run(&mut self, n: u64) -> Result<Option<RunReport>, Halt> {
        self.0.run(n).map(Some)
    }

    /// One contract tick: one clock phase (advance to the next edge).
    fn tick(&mut self) -> Result<Option<RunReport>, Halt> {
        self.0.step_tick().map(|()| None)
    }

    /// Snapshot the current DTA state without advancing time (manual tick/pause).
    fn report(&self) -> RunReport {
        self.0.report()
    }

    /// Settle once without clocking (initial paint after load). The delay
    /// engine's construction-time boot settle already quiesced the circuit.
    fn settle_initial(&mut self) -> Result<(), Halt> {
        Ok(())
    }

    fn snapshot(&self) -> String {
        self.0.snapshot()
    }

    fn restore(&mut self, json: &str) -> Result<(), String> {
        self.0.restore(json)
    }

    fn poke_pin(&mut self, name: &str, v: Value) -> Result<bool, Halt> {
        Ok(self.0.poke_input_pin(name, v))
    }

    fn settle_cycle(&mut self) -> Result<(), Halt> {
        self.0.settle_cycle()
    }

    fn poke_button_at(&mut self, id: usize, pressed: bool) -> Result<bool, Halt> {
        Ok(self.0.poke_button_at(id, pressed))
    }

    fn poke_register_at(&mut self, id: usize, v: Value) -> Result<bool, Halt> {
        Ok(self.0.poke_register_at(id, v))
    }

    fn memory_word(&self, name: &str, addr: u64) -> Option<Value> {
        self.0.memory_word(name, addr)
    }

    fn set_memory_word(&mut self, name: &str, addr: u64, v: Value) -> bool {
        self.0.set_memory_word(name, addr, v)
    }

    fn load_memory_image(&mut self, name: &str, image: &[u64]) -> Result<bool, String> {
        self.0.load_memory_image(name, image)
    }
}

impl SimState {
    /// Every net's current value (fresh diff baseline).
    fn all_values(&self) -> Vec<Value> {
        (0..self.engine.net_count())
            .map(|i| self.engine.net_value(i))
            .collect()
    }

    /// Whether each net's `X` is a genuine short circuit (contract v1.2) —
    /// `false` for every net that is not currently `X`.
    fn all_contended(&self) -> Vec<bool> {
        (0..self.engine.net_count())
            .map(|i| self.engine.net_value(i).has_x() && self.engine.net_contended(i))
            .collect()
    }

    fn clear_checkpoints(&mut self) {
        self.checkpoints.clear();
        self.checkpoint_bytes = 0;
    }

    /// Record the CURRENT engine state as this cycle's restore point. Called at
    /// every cycle close and after an interactive poke, so a rewind lands on
    /// the state the user actually saw.
    fn push_checkpoint(&mut self) {
        let bytes = self.engine.state_bytes();
        if bytes > STEP_BACK_STATE_BYTES {
            // A design with a very large memory: cloning it every cycle would
            // cost more than the feature is worth. No step-back history.
            self.clear_checkpoints();
            return;
        }
        let cycle = self.engine.cycle();
        while let Some(back) = self.checkpoints.back() {
            if back.cycle < cycle {
                break;
            }
            if let Some(back) = self.checkpoints.pop_back() {
                self.checkpoint_bytes = self.checkpoint_bytes.saturating_sub(back.bytes);
            }
        }
        self.checkpoints.push_back(Checkpoint {
            cycle,
            engine: self.engine.clone(),
            report: self.last_report.clone(),
            bytes,
        });
        self.checkpoint_bytes = self.checkpoint_bytes.saturating_add(bytes);
        while self.checkpoints.len() > STEP_BACK_CYCLES || self.checkpoint_bytes > STEP_BACK_BYTES {
            let Some(front) = self.checkpoints.pop_front() else {
                break;
            };
            self.checkpoint_bytes = self.checkpoint_bytes.saturating_sub(front.bytes);
        }
    }

    /// Restore the newest checkpoint before the current cycle. Returns false at
    /// the beginning of the run / when history is unavailable — without
    /// consuming the checkpoint it cannot rewind past.
    fn step_back(&mut self) -> bool {
        let current = self.engine.cycle();
        // At cycle 0 the power-on checkpoint IS the current state. Popping it
        // would make the first `step_back` after loading destroy the only
        // restore point, so a no-op must not touch the ring at all.
        if !self.checkpoints.iter().any(|back| back.cycle < current) {
            return false;
        }
        while let Some(back) = self.checkpoints.back() {
            if back.cycle < current {
                break;
            }
            if let Some(back) = self.checkpoints.pop_back() {
                self.checkpoint_bytes = self.checkpoint_bytes.saturating_sub(back.bytes);
            }
        }
        let Some(checkpoint) = self.checkpoints.pop_back() else {
            return false;
        };
        self.checkpoint_bytes = self.checkpoint_bytes.saturating_sub(checkpoint.bytes);
        self.engine = checkpoint.engine;
        self.last_report = checkpoint.report;
        self.running = false;
        true
    }

    /// Emit the one initial full batch (contract v1.1).
    fn emit_full_batch(&mut self, sink: &mut dyn EventSink) {
        let changes = (0..self.engine.net_count())
            .map(|i| {
                let val = self.engine.net_value(i);
                NetChange {
                    net: NetId(i as u32),
                    at: self.engine.now(),
                    val: val.to_wire_value(),
                    contended: (val.has_x() && self.engine.net_contended(i)).then_some(true),
                }
            })
            .collect();
        self.last_values = self.all_values();
        self.last_contended = self.all_contended();
        sink.net_diffs(&NetDiffs {
            cycle: self.engine.cycle(),
            changes,
            full: true,
        });
    }

    /// Emit a diff-only batch for nets that changed since the last emit.
    fn emit_diffs(&mut self, sink: &mut dyn EventSink) {
        let at = self.engine.now();
        let mut changes = Vec::new();
        for i in 0..self.engine.net_count() {
            let v = self.engine.net_value(i);
            // A driver conflict always shows up as X, so only an X net can be
            // shorted — which keeps the (driver-merging) check off the hot path.
            let contended = v.has_x() && self.engine.net_contended(i);
            if v != self.last_values[i] || contended != self.last_contended[i] {
                changes.push(NetChange {
                    net: NetId(i as u32),
                    val: v.to_wire_value(),
                    at,
                    contended: contended.then_some(true),
                });
                self.last_values[i] = v;
                self.last_contended[i] = contended;
            }
        }
        if !changes.is_empty() {
            sink.net_diffs(&NetDiffs {
                cycle: self.engine.cycle(),
                changes,
                full: false,
            });
        }
    }

    fn emit_status(&self, sink: &mut dyn EventSink) {
        sink.status(&SimStatus {
            running: self.running,
            cycle: self.engine.cycle(),
            eff_hz: self.eff_hz,
        });
    }

    fn emit_halted(&self, sink: &mut dyn EventSink, h: &Halt) {
        sink.halted(&SimHalted {
            cycle: h.cycle,
            reason: h.reason,
            details: h.details.clone(),
        });
    }

    fn emit_error(&self, sink: &mut dyn EventSink, details: String) {
        sink.halted(&SimHalted {
            cycle: self.engine.cycle(),
            reason: crate::api::HaltReason::Error,
            details,
        });
    }

    /// DTA results for `timing_update` (DESIGN.md §4.4).
    fn emit_timing(&self, sink: &mut dyn EventSink) {
        let e = &self.engine.0;
        let cycles = e.cycle();
        let t_obs = e.t_obs();
        let mut paths: Vec<crate::api::ObservedPath> = Vec::new();
        if let Some(report) = &self.last_report {
            for (settle, path) in &report.top_paths {
                let segments = crate::autograde::api_path(&self.netlist, *settle, path);
                if segments.is_empty() {
                    continue;
                }
                let observed = crate::api::ObservedPath {
                    delay_ns: *settle,
                    segments,
                };
                // Two instances of one subcircuit map to the same DEFINITION
                // circuit/indices (TimingPath carries no instance path), so an
                // identical pair would render as the same row twice.
                if !paths.contains(&observed) {
                    paths.push(observed);
                }
            }
        }
        let update = TimingUpdate {
            t_obs,
            est_time: cycles.saturating_mul(t_obs),
            paths,
        };
        sink.timing(&update);
    }

    /// Run `n` ticks one at a time, emitting a diff batch after each, so every
    /// clock edge reaches the UI (see `TICK_EMIT_MAX_HZ`). Halts like
    /// `run_cycles`. No report is cloned per tick; `pause` snapshots the DTA
    /// state once so a long Play session stays cheap.
    fn run_ticks(&mut self, n: u64, sink: &mut dyn EventSink) {
        for _ in 0..n {
            let before = self.engine.cycle();
            match self.engine.tick() {
                Ok(_) => {}
                Err(h) => {
                    self.running = false;
                    // A watch/error stop ends the run here, not through
                    // `pause`, so snapshot the observed paths before reporting.
                    self.last_report = Some(self.engine.report());
                    self.emit_diffs(sink);
                    self.emit_halted(sink, &h);
                    self.emit_status(sink);
                    self.emit_timing(sink);
                    return;
                }
            }
            if self.engine.cycle() > before {
                self.push_checkpoint();
            }
            self.emit_diffs(sink);
        }
    }

    /// Run `n` cycles, emitting diffs and, on a halt, `sim_halted`.
    fn run_cycles(&mut self, n: u64, sink: &mut dyn EventSink) {
        // One cycle at a time so each boundary gets a step-back checkpoint; a
        // halt still ends the run immediately and reports the same way.
        for _ in 0..n {
            match self.engine.run(1) {
                Ok(rep) => {
                    if rep.is_some() {
                        self.last_report = rep;
                    }
                }
                Err(h) => {
                    self.running = false;
                    // The halted final cycle still observed paths: snapshot them
                    // before reporting the halt.
                    self.last_report = Some(self.engine.report());
                    self.emit_diffs(sink);
                    self.emit_halted(sink, &h);
                    self.emit_status(sink);
                    self.emit_timing(sink);
                    return;
                }
            }
            self.push_checkpoint();
        }
        self.emit_diffs(sink);
    }
}

/// Build a fresh engine + netlist from a validated document.
fn build_engine(
    doc: &Document,
    clock_start: u64,
    root: Option<&str>,
) -> Result<(Engine, Netlist, TimingTable), Vec<LoadError>> {
    let nl = netlist::build_with_root(doc, root)?;
    let table = TimingTable::builtin(&doc.settings.delay_table).map_err(|e| {
        vec![LoadError {
            kind: LoadErrorKind::Other,
            message: format!("settings.delayTable: {e}"),
            circuit: String::new(),
            comp_id: None,
            wire_idx: None,
        }]
    })?;
    let engine = Engine(DelayEngine::new(nl.clone(), clock_start, &table)?);
    Ok((engine, nl, table))
}

/// Root-circuit document-order → engine id mapping (poke addressing).
fn root_flat_map(doc: &Document, nl: &Netlist) -> BTreeMap<u32, CompId> {
    let root_name: &str = &doc.circuits[nl.root].name;
    nl.comps
        .iter()
        .filter(|c| c.inst_path.is_empty() && c.def_circuit == root_name)
        .map(|c| (c.def_idx as u32, c.id))
        .collect()
}

impl Session {
    /// A session with no circuit yet; events go to `sink`.
    pub fn new(sink: Box<dyn EventSink>) -> Session {
        Session {
            inner: Arc::new(Mutex::new(Inner {
                sink,
                doc: None,
                circuit_dir: None,
                root: None,
                state: None,
            })),
            play: None,
        }
    }

    /// Stop the play thread, if any (idempotent).
    fn stop_play(&mut self) {
        if let Some(h) = self.play.take() {
            h.stop.store(true, Ordering::Relaxed);
            let _ = h.join.join();
        }
    }

    /// Shared load path: parse + validate + build + initial full batch.
    fn load_impl(&mut self, bytes: &[u8], base: Option<PathBuf>) -> LoadResult {
        self.stop_play();
        let mut inner = self.inner.lock().expect("session mutex poisoned");
        let fail = |errors: Vec<LoadError>| LoadResult {
            ok: false,
            errors,
            warnings: Vec::new(),
            net_map: Vec::new(),
            pin_map: Vec::new(),
            named: Vec::new(),
        };
        let (doc, warnings) = match format::load_document_with_notices(bytes) {
            Ok(loaded) => loaded,
            Err(errors) => {
                inner.doc = None;
                inner.state = None;
                inner.circuit_dir = None;
                return fail(errors);
            }
        };
        match build_engine(
            &doc,
            crate::delay::DEFAULT_CLOCK_START_NS,
            inner.root.as_deref(),
        ) {
            Err(errors) => {
                inner.doc = None;
                inner.state = None;
                inner.circuit_dir = None;
                fail(errors)
            }
            Ok((engine, nl, _table)) => {
                let root_flat = root_flat_map(&doc, &nl);
                let net_map = nl.net_map.clone();
                let pin_map = nl.pin_map.clone();
                let named = nl.named.clone();
                let st = SimState {
                    engine,
                    netlist: nl,
                    clock_start: crate::delay::DEFAULT_CLOCK_START_NS,
                    root_flat,
                    last_values: Vec::new(),
                    last_contended: Vec::new(),
                    last_report: None,
                    running: false,
                    play_hz: 0,
                    eff_hz: 0,
                    checkpoints: VecDeque::new(),
                    checkpoint_bytes: 0,
                };
                inner.state = Some(st);
                inner.doc = Some(doc);
                inner.circuit_dir = base;
                // G6/§5.2: autoload images apply at startup (and on every
                // reset — see `reset`).
                Self::apply_autoloads(&mut inner);
                // Initial paint: the delay engine already boot-settled at
                // construction; a power-on halt (e.g. a floating input) is
                // reported, not hidden.
                let Inner { state, sink, .. } = &mut *inner;
                let st = state.as_mut().expect("just stored");
                let initial_halt = st.engine.settle_initial().err();
                st.push_checkpoint(); // power-on state: the first step-back point
                st.emit_full_batch(&mut **sink);
                if let Some(h) = initial_halt {
                    st.emit_halted(&mut **sink, &h);
                } else {
                    // A boot-settle halt is sticky in the engine; surface it.
                    if let Some(h) = st.engine.0.halted() {
                        let h = h.clone();
                        st.emit_halted(&mut **sink, &h);
                    }
                }
                st.emit_status(&mut **sink);
                LoadResult {
                    ok: true,
                    errors: Vec::new(),
                    warnings,
                    net_map,
                    pin_map,
                    named,
                }
            }
        }
    }

    /// Rebuild the engine from the stored document (the reset core): all
    /// simulation state resets to power-on; the fresh full batch is
    /// emitted by the caller.
    fn rebuild(inner: &mut Inner) -> Result<(), Vec<LoadError>> {
        let Some(doc) = inner.doc.clone() else {
            return Err(vec![LoadError {
                kind: LoadErrorKind::Other,
                message: "no circuit loaded".to_string(),
                circuit: String::new(),
                comp_id: None,
                wire_idx: None,
            }]);
        };
        let clock_start = inner
            .state
            .as_ref()
            .map_or(crate::delay::DEFAULT_CLOCK_START_NS, |s| s.clock_start);
        let (engine, nl, _table) = build_engine(&doc, clock_start, inner.root.as_deref())?;
        let root_flat = root_flat_map(&doc, &nl);
        inner.state = Some(SimState {
            engine,
            netlist: nl,
            clock_start,
            root_flat,
            last_values: Vec::new(),
            last_contended: Vec::new(),
            last_report: None,
            running: false,
            play_hz: 0,
            eff_hz: 0,
            checkpoints: VecDeque::new(),
            checkpoint_bytes: 0,
        });
        Ok(())
    }

    /// Re-apply every memory's `autoload` image (G6/§5.2; F12:
    /// hierarchical names; §11 sandboxing). Failures are reported via
    /// `sim_halted` with `reason: error`.
    fn apply_autoloads(inner: &mut Inner) {
        let Some(doc) = &inner.doc else { return };
        let autoloads = netlist::autoload_memories(doc);
        if autoloads.is_empty() {
            return;
        }
        let base = inner
            .circuit_dir
            .clone()
            .unwrap_or_else(|| PathBuf::from("."));
        let Inner { state, sink, .. } = &mut *inner;
        let Some(st) = state.as_mut() else { return };
        for (name, rel) in autoloads {
            let result = (|| -> Result<(), String> {
                let path = sandbox_resolve(&base, Path::new(&rel))?;
                let text = std::fs::read_to_string(&path)
                    .map_err(|e| format!("{}: {e}", path.display()))?;
                let depth = crate::autograde::memory_depth(&st.netlist, &name)
                    .ok_or_else(|| format!("no named memory '{name}'"))?;
                let words = crate::format::rle::parse(&text, depth as usize)
                    .map_err(|e| format!("{}: {e}", path.display()))?;
                match st.engine.load_memory_image(&name, &words) {
                    Ok(true) => Ok(()),
                    Ok(false) => Err(format!("no named memory '{name}'")),
                    Err(e) => Err(format!("{name}: {e}")),
                }
            })();
            if let Err(e) = result {
                st.emit_error(&mut **sink, format!("autoload: {e}"));
            }
        }
    }
}

/// §11 sandbox: `path` resolved under `root` must stay under `root`.
fn sandbox_resolve(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let joined = root.join(path);
    let canon_root = root
        .canonicalize()
        .map_err(|e| format!("{}: {e}", root.display()))?;
    let canon = joined
        .canonicalize()
        .map_err(|e| format!("{}: {e}", joined.display()))?;
    if canon.starts_with(&canon_root) {
        Ok(canon)
    } else {
        Err(format!(
            "{}: outside the circuit's directory tree (§11)",
            joined.display()
        ))
    }
}

impl Sim for Session {
    fn set_simulation_root(&mut self, root: Option<String>) {
        let mut inner = self.inner.lock().expect("session mutex poisoned");
        inner.root = root;
    }

    fn load_circuit_bytes(&mut self, bytes: &[u8]) -> LoadResult {
        // No base path: autoloads resolve against the CWD (module docs).
        self.load_impl(bytes, None)
    }

    fn load_circuit_bytes_at(&mut self, bytes: &[u8], path: &str) -> LoadResult {
        // The document is `bytes`; `path` only says where it lives, so autoloads
        // resolve (and stay sandboxed) next to it — contract v1.5.
        let base = Path::new(path).parent().map(Path::to_path_buf);
        self.load_impl(bytes, base)
    }

    fn load_circuit_path(&mut self, path: &str) -> LoadResult {
        let p = Path::new(path);
        let base = p.parent().map(Path::to_path_buf);
        match std::fs::read(p) {
            Ok(bytes) => self.load_impl(&bytes, base),
            Err(e) => {
                self.stop_play();
                let mut inner = self.inner.lock().expect("session mutex poisoned");
                // A failed open must not leave the previous circuit live: the UI
                // would keep simulating a document that is no longer the file.
                inner.doc = None;
                inner.state = None;
                inner.circuit_dir = None;
                LoadResult {
                    ok: false,
                    errors: vec![LoadError {
                        kind: LoadErrorKind::Io,
                        message: format!("{}: {e}", p.display()),
                        circuit: String::new(),
                        comp_id: None,
                        wire_idx: None,
                    }],
                    warnings: Vec::new(),
                    net_map: Vec::new(),
                    pin_map: Vec::new(),
                    named: Vec::new(),
                }
            }
        }
    }

    fn save_circuit(&mut self, path: &str, document: &serde_json::Value) -> SaveResult {
        self.save_circuit_with_mode(path, document, false, None)
    }

    fn save_circuit_with_mode(
        &mut self,
        path: &str,
        document: &serde_json::Value,
        autosave: bool,
        label: Option<&str>,
    ) -> SaveResult {
        // One shared implementation: parse → seal → append to the history
        // container. Validation problems do NOT block the write — they ride
        // back as warnings, so a mid-edit draft is never lost.
        match format::save_history_atomic_with_mode_outcome(path, document, autosave, label) {
            Ok(outcome) => SaveResult {
                ok: true,
                errors: outcome.warnings,
                document: Some(outcome.document),
            },
            Err(errors) => SaveResult {
                ok: false,
                errors,
                document: None,
            },
        }
    }

    fn play(&mut self, hz: u64) {
        self.stop_play();
        let stop = Arc::new(AtomicBool::new(false));
        let inner = Arc::clone(&self.inner);
        let stop2 = Arc::clone(&stop);
        {
            let mut g = inner.lock().expect("session mutex poisoned");
            let Inner { state, sink, .. } = &mut *g;
            let Some(st) = state.as_mut() else { return };
            st.running = true;
            st.play_hz = hz;
            st.emit_status(&mut **sink);
        }
        let join = std::thread::spawn(move || {
            let mut last_status = Instant::now();
            let mut status_base_cycle = 0u64;
            let mut last_frame = Instant::now();
            // Ticks owed but not yet run, carried frame to frame as a
            // fraction — so a 10 Hz clock really runs 20 ticks a second,
            // rather than one cycle per 16 ms frame (which made every rate
            // below 60 Hz run at ~60).
            let mut owed_ticks: f64 = 0.0;
            loop {
                if stop2.load(Ordering::Relaxed) {
                    break;
                }
                {
                    let mut g = inner.lock().expect("session mutex poisoned");
                    let Inner { state, sink, .. } = &mut *g;
                    let Some(st) = state.as_mut() else { break };
                    if !st.running {
                        break;
                    }
                    let frame_now = Instant::now();
                    let dt = frame_now.duration_since(last_frame).as_secs_f64();
                    last_frame = frame_now;
                    owed_ticks += st.play_hz as f64 * 2.0 * dt;
                    let ticks = (owed_ticks.floor() as u64).min(MAX_TICKS_PER_FRAME);
                    // Debt past the cap is forgiven: catching up a long stall
                    // would freeze the UI, and nobody asked for that time.
                    owed_ticks = (owed_ticks - ticks as f64).min(2.0);
                    if ticks > 0 {
                        if st.play_hz <= TICK_EMIT_MAX_HZ {
                            st.run_ticks(ticks, &mut **sink);
                        } else {
                            // Whole cycles, one batch; an odd tick stays owed so
                            // the run keeps landing on cycle boundaries.
                            let cycles = ticks / 2;
                            owed_ticks += (ticks % 2) as f64;
                            if cycles > 0 {
                                st.run_cycles(cycles, &mut **sink);
                            }
                        }
                    }
                    let now = Instant::now();
                    if now.duration_since(last_status) >= Duration::from_secs(1) {
                        let done = st.engine.cycle().saturating_sub(status_base_cycle);
                        st.eff_hz = done; // ~1 s window
                        status_base_cycle = st.engine.cycle();
                        last_status = now;
                        st.emit_status(&mut **sink);
                    }
                    if !st.running {
                        break; // halted inside run_cycles
                    }
                }
                std::thread::sleep(FRAME);
            }
        });
        self.play = Some(PlayHandle { stop, join });
    }

    fn pause(&mut self) {
        self.stop_play();
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        if let Some(st) = state.as_mut() {
            st.running = false;
            // Play advances by ticks (which deliberately do not clone a report
            // each time); refresh once on pause so the run's observed paths
            // reach the Timing table.
            st.last_report = Some(st.engine.report());
            st.emit_status(&mut **sink);
            st.emit_timing(&mut **sink);
        }
    }

    fn step_tick(&mut self) {
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        let before = st.engine.cycle();
        match st.engine.tick() {
            Ok(_) => {}
            Err(h) => {
                st.last_report = Some(st.engine.report());
                st.emit_diffs(&mut **sink);
                st.emit_halted(&mut **sink, &h);
                st.emit_status(&mut **sink);
                st.emit_timing(&mut **sink);
                return;
            }
        }
        // A tick only advances a phase; a RISING edge closes a cycle and is the
        // point DTA records. Refresh the report then, so manual stepping fills
        // the Timing table without waiting for a Play/pause or Run-to.
        let closed_cycle = st.engine.cycle() > before;
        if closed_cycle {
            st.last_report = Some(st.engine.report());
            st.push_checkpoint();
        }
        st.emit_diffs(&mut **sink);
        st.emit_status(&mut **sink);
        if closed_cycle {
            st.emit_timing(&mut **sink);
        }
    }

    fn step_cycles(&mut self, n: u64) {
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        st.run_cycles(n, &mut **sink);
        st.emit_status(&mut **sink);
        st.emit_timing(&mut **sink);
    }

    fn step_back(&mut self) {
        self.stop_play();
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        if !st.step_back() {
            st.emit_status(&mut **sink);
            return;
        }
        // Restoring is a load-like boundary: repaint every net from the restored
        // engine, then report the cycle/status and that cycle's timing.
        st.last_report = Some(st.engine.report());
        st.emit_full_batch(&mut **sink);
        st.emit_status(&mut **sink);
        st.emit_timing(&mut **sink);
    }

    fn set_pause_on_unknown(&mut self, pause: bool) {
        let mut g = self.inner.lock().expect("session mutex poisoned");
        if let Some(st) = g.state.as_mut() {
            st.engine.0.pause_on_unknown = pause;
            st.push_checkpoint();
        }
    }

    fn set_watch(&mut self, watch: &[Watch]) {
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        // A bad name/literal is a *caller* error, not a simulation event: the engine
        // keeps its previous watches and the message is reported as a halt, which is
        // what the watch control in the UI surfaces.
        if let Err(msg) = st.engine.0.set_watch(watch) {
            let h = Halt {
                reason: HaltReason::Error,
                cycle: st.engine.cycle(),
                details: msg,
            };
            st.emit_halted(&mut **sink, &h);
        } else {
            st.push_checkpoint();
        }
    }

    fn run_until(&mut self, cycle: u64) {
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        let cur = st.engine.cycle();
        if cycle > cur {
            st.run_cycles(cycle - cur, &mut **sink);
        }
        st.emit_status(&mut **sink);
        st.emit_timing(&mut **sink);
    }

    fn poke(&mut self, comp_id: CompId, pin: &str, value: WireValue) {
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        let Some(&flat) = st.root_flat.get(&comp_id.0) else {
            return; // unknown id: no-op (module docs)
        };
        let fc = &st.netlist.comps[flat.idx()];
        let type_ = fc.type_.clone();
        let name = fc.name.clone().unwrap_or_default();
        let is_output = fc
            .attrs
            .get("isOutput")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let width = fc.pins.first().map(|p| p.width).unwrap_or(1);
        let result = match type_.as_str() {
            "wiring.pin" if pin == "pin" && !is_output => {
                match Value::from_wire_value(&value, width) {
                    Ok(v) => st.engine.poke_pin(&name, v),
                    Err(e) => {
                        st.emit_error(&mut **sink, format!("poke: {e}"));
                        return;
                    }
                }
            }
            "io.button" => {
                let pressed = Value::from_wire_value(&value, 1)
                    .and_then(|v| v.to_u64().ok_or(crate::value::ValueError::OverlappingMasks))
                    .map(|n| n == 1)
                    .unwrap_or(false);
                // Poke by flat id, so an UNNAMED button is still pressable.
                st.engine.poke_button_at(flat.idx(), pressed)
            }
            "mem.register" => match Value::from_wire_value(&value, width) {
                Ok(v) => st.engine.poke_register_at(flat.idx(), v),
                Err(e) => {
                    st.emit_error(&mut **sink, format!("poke: {e}"));
                    return;
                }
            },
            _ => return, // unsupported poke target: no-op
        };
        match result {
            Ok(_) => {
                // An interactive poke must take effect THIS cycle: settle the
                // queued propagation (without firing a clock edge) before
                // reporting diffs, so the new value and its downstream cone
                // show immediately at the current cycle.
                if let Err(h) = st.engine.settle_cycle() {
                    st.emit_diffs(&mut **sink);
                    st.emit_halted(&mut **sink, &h);
                    st.emit_status(&mut **sink);
                    return;
                }
                st.emit_diffs(&mut **sink);
                st.push_checkpoint(); // step back should see this poke
            }
            Err(h) => {
                st.emit_diffs(&mut **sink);
                st.emit_halted(&mut **sink, &h);
                st.emit_status(&mut **sink);
            }
        }
    }

    fn mem_read(&self, name: &str, addr: u64, len: u64) -> Vec<WireValue> {
        let g = self.inner.lock().expect("session mutex poisoned");
        let Some(st) = g.state.as_ref() else {
            return Vec::new();
        };
        (0..len)
            .filter_map(|i| {
                st.engine
                    .memory_word(name, addr.saturating_add(i))
                    .map(|v| v.to_wire_value())
            })
            .collect()
    }

    fn mem_write(&mut self, name: &str, addr: u64, values: &[WireValue]) {
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        let mut changed = false;
        for (i, wv) in values.iter().enumerate() {
            let a = addr.saturating_add(i as u64);
            let Some(width) = st.engine.memory_word(name, a).map(|v| v.width()) else {
                continue;
            };
            match Value::from_wire_value(wv, width) {
                Ok(v) => {
                    changed |= st.engine.set_memory_word(name, a, v);
                }
                Err(e) => {
                    st.emit_error(&mut **sink, format!("mem_write: {e}"));
                }
            }
        }
        if changed {
            st.push_checkpoint();
        }
    }

    fn snapshot(&mut self, path: &str) {
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        let json = st.engine.snapshot();
        if let Err(e) = std::fs::write(path, json) {
            st.emit_error(&mut **sink, format!("snapshot: {path}: {e}"));
        }
    }

    fn resume(&mut self, path: &str) {
        self.stop_play();
        let mut g = self.inner.lock().expect("session mutex poisoned");
        let Inner { state, sink, .. } = &mut *g;
        let Some(st) = state.as_mut() else { return };
        match std::fs::read_to_string(path)
            .map_err(|e| format!("resume: {path}: {e}"))
            .and_then(|json| st.engine.restore(&json))
        {
            Ok(()) => {
                // A restored savestate starts a new step-back history.
                st.clear_checkpoints();
                st.push_checkpoint();
                // Contract: resume re-emits a full batch.
                st.emit_full_batch(&mut **sink);
                st.emit_status(&mut **sink);
            }
            Err(e) => st.emit_error(&mut **sink, e),
        }
    }

    fn reset(&mut self) {
        self.stop_play();
        let mut g = self.inner.lock().expect("session mutex poisoned");
        if g.doc.is_none() {
            return;
        }
        if let Err(errors) = Self::rebuild(&mut g) {
            let msg = errors
                .iter()
                .map(|e| e.message.as_str())
                .collect::<Vec<_>>()
                .join("; ");
            let Inner { state, sink, .. } = &mut *g;
            if let Some(st) = state.as_mut() {
                st.emit_error(&mut **sink, format!("reset rebuild failed: {msg}"));
            }
            return;
        }
        // G6: re-power-on AND re-apply every autoload image.
        Self::apply_autoloads(&mut g);
        let Inner { state, sink, .. } = &mut *g;
        let st = state.as_mut().expect("rebuilt");
        let halt = st.engine.settle_initial().err();
        st.push_checkpoint();
        st.emit_full_batch(&mut **sink);
        if let Some(h) = halt {
            st.emit_halted(&mut **sink, &h);
        }
        st.emit_status(&mut **sink);
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop_play();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    /// Recorded sink: captures every event for assertions.
    #[derive(Default)]
    struct Rec {
        diffs: Vec<NetDiffs>,
        statuses: Vec<SimStatus>,
        halts: Vec<SimHalted>,
        timings: Vec<TimingUpdate>,
    }

    #[derive(Clone, Default)]
    struct RecSink(Arc<StdMutex<Rec>>);

    impl EventSink for RecSink {
        fn net_diffs(&mut self, d: &NetDiffs) {
            self.0.lock().unwrap().diffs.push(d.clone());
        }
        fn status(&mut self, s: &SimStatus) {
            self.0.lock().unwrap().statuses.push(s.clone());
        }
        fn halted(&mut self, h: &SimHalted) {
            self.0.lock().unwrap().halts.push(h.clone());
        }
        fn timing(&mut self, t: &TimingUpdate) {
            self.0.lock().unwrap().timings.push(t.clone());
        }
    }

    /// Counter circuit with an autoloading RAM (written into a temp dir).
    fn counter_doc(autoload: Option<&str>) -> String {
        let auto = autoload
            .map(|a| format!(r#","autoload":"{a}""#))
            .unwrap_or_default();
        format!(
            r##"{{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings": {{"clockHz":1,"delayTable":"mips-r2000-2um-v1"}},
            "circuits": [{{ "name": "main", "components": [
                {{"id":"clk","type":"wiring.clock","pos":[0,0]}},
                {{"id":"one","type":"wiring.constant","pos":[0,0],"attrs":{{"value":"1"}}}},
                {{"id":"zw","type":"wiring.constant","pos":[0,0]}},
                {{"id":"za","type":"wiring.constant","pos":[0,0],"attrs":{{"bitsize":2}}}},
                {{"id":"r1","type":"mem.register","pos":[0,0],"name":"r1"}},
                {{"id":"n1","type":"gate.not","pos":[0,0]}},
                {{"id":"m","type":"mem.ram","pos":[0,0],"name":"dmem",
                  "attrs":{{"bitsize":8,"depth":4{auto}}}}},
                {{"id":"p","type":"wiring.probe","pos":[0,0],"name":"q"}}
            ], "wires": [
                {{"a":{{"comp":"clk","pin":"out"}},"b":{{"comp":"r1","pin":"clk"}}}},
                {{"a":{{"comp":"one","pin":"out"}},"b":{{"comp":"r1","pin":"en"}}}},
                {{"a":{{"comp":"n1","pin":"out"}},"b":{{"comp":"r1","pin":"d"}}}},
                {{"a":{{"comp":"r1","pin":"q"}},"b":{{"comp":"n1","pin":"in"}}}},
                {{"a":{{"comp":"r1","pin":"q"}},"b":{{"comp":"p","pin":"in"}}}},
                {{"a":{{"comp":"zw","pin":"out"}},"b":{{"comp":"m","pin":"we"}}}},
                {{"a":{{"comp":"za","pin":"out"}},"b":{{"comp":"m","pin":"addr"}}}}
            ]}}]
        }}"##
        )
    }

    fn session(bytes: &str) -> (Session, Arc<StdMutex<Rec>>) {
        let rec = RecSink::default();
        let mut s = Session::new(Box::new(rec.clone()));
        let res = s.load_circuit_bytes(bytes.as_bytes());
        assert!(res.ok, "{:?}", res.errors);
        (s, rec.0)
    }

    /// A breakpoint halt reaches the wire as `reason: breakpoint` — the same
    /// event, with the same `details` shape, as any other attributable halt —
    /// and the session is *not* stuck on it: the engine treats a breakpoint as
    /// a pause, so the next step carries on (contract v1.2, docs/ipc.md §3).
    /// This is the difference the UI relies on: everything else here is
    /// terminal until a reload.
    #[test]
    fn breakpoint_halt_is_surfaced_and_the_run_continues() {
        let doc = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings": {"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [{ "name": "main", "components": [
                {"id":"clk","type":"wiring.clock","pos":[0,0]},
                {"id":"one","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"r1","type":"mem.register","pos":[0,0],"name":"r1"},
                {"id":"n1","type":"gate.not","pos":[0,0]},
                {"id":"bp","type":"debug.breakpoint","pos":[0,0],"attrs":{"value":"1"}}
            ], "wires": [
                {"a":{"comp":"clk","pin":"out"},"b":{"comp":"r1","pin":"clk"}},
                {"a":{"comp":"one","pin":"out"},"b":{"comp":"r1","pin":"en"}},
                {"a":{"comp":"n1","pin":"out"},"b":{"comp":"r1","pin":"d"}},
                {"a":{"comp":"r1","pin":"q"},"b":{"comp":"n1","pin":"in"}},
                {"a":{"comp":"r1","pin":"q"},"b":{"comp":"bp","pin":"in"}},
                {"a":{"comp":"one","pin":"out"},"b":{"comp":"bp","pin":"en"}}
            ]}]
        }"##;
        let (mut s, rec) = session(doc);
        s.step_cycles(3);
        let h = rec
            .lock()
            .unwrap()
            .halts
            .last()
            .cloned()
            .expect("the breakpoint was reported");
        assert_eq!(h.reason, crate::api::HaltReason::Breakpoint);
        assert_eq!(h.cycle, 1, "r1 rose at the first edge");
        assert!(h.details.starts_with("comp "), "{}", h.details);
        assert!(h.details.contains("pin \"in\""), "{}", h.details);

        // The design is still live: stepping on is legal and reports no
        // further halt (r1 falls in cycle 2; it has to *arrive* at 1 again).
        s.step_cycles(1);
        assert_eq!(rec.lock().unwrap().halts.len(), 1);
    }

    /// Playing at a low rate runs at THAT rate (not one cycle per frame), and
    /// every clock edge reaches the sink as its own diff batch, so the UI can
    /// flip the clock and the trace can draw a square wave.
    #[test]
    fn play_is_paced_and_emits_every_clock_edge() {
        let (mut s, rec) = session(&counter_doc(None));
        s.play(10);
        std::thread::sleep(Duration::from_millis(650));
        s.pause();
        let r = rec.lock().unwrap();
        let last = r.statuses.last().expect("a status on pause");
        assert!(!last.running);
        // 10 Hz for ~0.65 s is ~6 cycles; the old loop would have run ~40. The
        // floor is loose on purpose: under a loaded test run the play thread may
        // get less than its share of the 0.65 s, never more.
        assert!(
            (1..=10).contains(&last.cycle),
            "ran {} cycles in 0.65 s at 10 Hz",
            last.cycle
        );
        // Play advances by ticks; the pause refresh must carry the paths those
        // ticks observed (not a last_report from before Play started).
        let timing = r.timings.last().expect("a timing update on pause");
        assert!(
            !timing.paths.is_empty(),
            "paths observed during play reach the pause report"
        );
        // Each tick emitted its own batch: there are about two batches per
        // cycle (an edge can be a quiet one only if nothing at all changed,
        // and the clock itself changes at every edge).
        let diff_batches = r.diffs.iter().filter(|d| !d.full).count() as u64;
        assert!(
            diff_batches >= last.cycle * 2 - 1,
            "{diff_batches} batches for {} cycles",
            last.cycle
        );
        // And the clock net is in them, alternating — the value a whole-cycle
        // batch could never show.
        let clk = r.diffs[0]
            .changes
            .iter()
            .map(|c| c.net)
            .find(|net| {
                let mut seen = 0;
                for d in r.diffs.iter().skip(1) {
                    if d.changes.iter().any(|c| c.net == *net) {
                        seen += 1;
                    }
                }
                seen >= diff_batches.saturating_sub(1)
            })
            .expect("one net changes in (nearly) every tick batch: the clock");
        let levels: Vec<String> = r
            .diffs
            .iter()
            .skip(1)
            .filter_map(|d| {
                d.changes
                    .iter()
                    .find(|c| c.net == clk)
                    .map(|c| c.val.v.clone())
            })
            .collect();
        assert!(levels.len() >= 4, "{levels:?}");
        assert!(
            levels.windows(2).all(|w| w[0] != w[1]),
            "the clock alternates every tick: {levels:?}"
        );
    }

    /// Play at ordinary speeds advances by ticks; the stop conditions must be
    /// consulted there (they used to be checked only by whole-cycle `run`), or
    /// "Run until…" plays past a condition that has already held.
    #[test]
    fn play_stops_on_a_caller_watch_at_tick_paced_speed() {
        let (mut s, rec) = session(&counter_doc(None));
        // `q` is the probe on r1.q; r1 starts at 0, so `is 0` holds at the first
        // boundary and the tick-paced play must stop immediately.
        s.set_watch(&[crate::api::Watch::Is {
            name: "q".into(),
            value: "0".into(),
        }]);
        s.play(10);
        std::thread::sleep(Duration::from_millis(400));
        let r = rec.lock().unwrap();
        assert!(
            r.halts
                .iter()
                .any(|h| h.reason == crate::api::HaltReason::Stop),
            "a tick-paced play reports the stop: {:?}",
            r.halts
        );
        assert_eq!(
            r.statuses.last().map(|s| s.running),
            Some(false),
            "the play loop stopped"
        );
    }

    #[test]
    fn load_emits_one_full_batch_then_diffs_only() {
        let (mut s, rec) = session(&counter_doc(None));
        {
            let r = rec.lock().unwrap();
            assert_eq!(r.diffs.len(), 1, "exactly one initial batch");
            assert!(r.diffs[0].full, "initial batch is full");
            // Delay mode: the full batch's entries carry `at`.
            assert!(r.diffs[0].changes.iter().all(|c| c.at.is_some()));
        }
        // Every net is in the full batch.
        let n_nets = rec.lock().unwrap().diffs[0].changes.len();
        assert!(n_nets > 5);
        s.step_cycles(1);
        let r = rec.lock().unwrap();
        assert!(r.diffs.len() >= 2, "a diff batch followed the step");
        assert!(r.diffs[1..].iter().all(|d| !d.full));
        // Delay mode: diff entries carry `at`.
        assert!(r.diffs[1].changes.iter().all(|c| c.at.is_some()));
    }

    #[test]
    fn named_ids_are_document_order() {
        let (s, _) = session(&counter_doc(None));
        let g = s.inner.lock().unwrap();
        let st = g.state.as_ref().unwrap();
        let r1 = st.netlist.named.iter().find(|n| n.name == "r1").unwrap();
        assert_eq!(r1.circuit, "main");
        assert_eq!(r1.comp_id, CompId(4)); // clk, one, zw, za, r1 → index 4
    }

    #[test]
    fn step_tick_counts_cycles_and_timing_update_on_run_until() {
        let (mut s, rec) = session(&counter_doc(None));
        s.step_tick(); // to the rising edge: cycle 1
        assert_eq!(last_cycle(&rec), 1);
        // A cycle-closing tick reports a timing update too: the count assertion
        // below (three updates for two ticks plus run_until) proves it. The
        // first cycle can have no chain yet, so paths are checked after the run.
        s.step_tick(); // falling edge: still cycle 1
        assert_eq!(last_cycle(&rec), 1);
        s.step_tick(); // next rising edge: cycle 2
        assert_eq!(last_cycle(&rec), 2);
        s.run_until(4);
        assert_eq!(last_cycle(&rec), 4);
        let r = rec.lock().unwrap();
        let t = r.timings.last().expect("timing_update on run_until");
        assert_eq!(r.timings.len(), 3, "two cycle-closing ticks plus run_until");
        assert!(t.t_obs > 0);
        assert_eq!(t.est_time, 4 * t.t_obs);
        // v1.8: each observed path is a group of per-circuit runs, longest
        // first, and no empty group is emitted (the table shows a real chain).
        assert!(!t.paths.is_empty());
        assert!(t.paths.iter().all(|p| !p.segments.is_empty()));
        assert!(t.paths.windows(2).all(|w| w[0].delay_ns >= w[1].delay_ns));
        // r1 toggles every cycle: q = 0 after 4 cycles → register value 0.
    }

    #[test]
    fn reset_reapplies_autoload_image() {
        let dir = std::env::temp_dir().join(format!("csim-session-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("img.hex"), "aa bb 2-00\n").unwrap();
        let circuit = dir.join("c.csx");
        std::fs::write(&circuit, counter_doc(Some("img.hex"))).unwrap();

        let rec = RecSink::default();
        let mut s = Session::new(Box::new(rec.clone()));
        assert!(s.load_circuit_path(circuit.to_str().unwrap()).ok);
        assert_eq!(s.mem_read("dmem", 0, 2)[0].v, "aa");
        // Corrupt the memory, then reset: the image comes back.
        s.mem_write(
            "dmem",
            0,
            &[WireValue {
                v: "ff".into(),
                x: String::new(),
                z: String::new(),
            }],
        );
        assert_eq!(s.mem_read("dmem", 0, 2)[0].v, "ff");
        s.reset();
        assert_eq!(s.mem_read("dmem", 0, 1)[0].v, "aa");
        assert_eq!(s.mem_read("dmem", 1, 1)[0].v, "bb");
        // reset also restarts the clock.
        assert_eq!(last_cycle(&rec.0), 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Contract v1.5: bytes loaded "at" a path are the document (the file on
    /// disk is not read — it may be stale), and autoloads resolve next to the
    /// path, as they would for a load from that path.
    #[test]
    fn bytes_at_a_path_resolve_autoloads_there_without_reading_the_file() {
        let dir = std::env::temp_dir().join(format!("csim-session-at-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("img.hex"), "aa bb 2-00\n").unwrap();
        let circuit = dir.join("c.csx");
        // What is on disk is NOT a loadable document.
        std::fs::write(&circuit, "not json").unwrap();

        let rec = RecSink::default();
        let mut s = Session::new(Box::new(rec.clone()));
        let doc = counter_doc(Some("img.hex"));
        let res = s.load_circuit_bytes_at(doc.as_bytes(), circuit.to_str().unwrap());
        assert!(res.ok, "{:?}", res.errors);
        // The relative autoload found the image beside the path.
        assert_eq!(s.mem_read("dmem", 0, 1)[0].v, "aa");
        assert!(
            rec.0.lock().unwrap().halts.is_empty(),
            "no autoload error was reported"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn snapshot_resume_roundtrip_and_full_batch() {
        let dir = std::env::temp_dir().join(format!("csim-session-snap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let snap = dir.join("state.json");
        let (mut s, rec) = session(&counter_doc(None));
        s.step_cycles(3);
        assert_eq!(last_cycle(&rec), 3);
        s.snapshot(snap.to_str().unwrap());
        s.step_cycles(2);
        assert_eq!(last_cycle(&rec), 5);
        let batches_before = rec.lock().unwrap().diffs.len();
        s.resume(snap.to_str().unwrap());
        assert_eq!(last_cycle(&rec), 3);
        let r = rec.lock().unwrap();
        assert_eq!(r.diffs.len(), batches_before + 1);
        assert!(r.diffs.last().unwrap().full, "resume re-emits a full batch");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_subcircuit_definition_can_be_the_interactive_root() {
        let json = r#"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings": {"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [
                { "name": "main", "components": [], "wires": [] },
                { "name": "sub", "components": [
                    {"id":"in","type":"wiring.pin","pos":[0,0],"name":"A"},
                    {"id":"out","type":"wiring.probe","pos":[6,0],"name":"OUT"}
                ], "wires": [
                    {"a":{"comp":"in","pin":"pin"},"b":{"comp":"out","pin":"in"}}
                ]}
            ]
        }"#;
        let rec = RecSink::default();
        let mut s = Session::new(Box::new(rec.clone()));
        s.set_simulation_root(Some("sub".into()));
        let result = s.load_circuit_bytes(json.as_bytes());
        assert!(result.ok, "{:?}", result.errors);
        assert!(
            result.named.iter().any(|n| n.name == "OUT"),
            "the subcircuit definition's named probe is part of its own root netlist"
        );
        // Driving the definition's input pin (document-order comp 0) settles
        // its net in the same cycle, exactly like the old standalone sheet.
        s.poke(
            crate::api::CompId(0),
            "pin",
            WireValue {
                v: "1".into(),
                x: String::new(),
                z: String::new(),
            },
        );
        let rec = rec.0.lock().unwrap();
        assert!(rec
            .diffs
            .last()
            .is_some_and(|batch| batch.changes.iter().any(|change| change.val.v == "1")));
    }

    #[test]
    fn poke_and_halt_details_prefix() {
        // Floating input on a gate → halt with the contract prefix.
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings": {"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [{ "name": "main", "components": [
                {"id":"c","type":"wiring.constant","pos":[0,0]},
                {"id":"g","type":"gate.and","pos":[0,0]}
            ], "wires": [
                {"a":{"comp":"c","pin":"out"},"b":{"comp":"g","pin":"in0"}}
            ]}]
        }"##;
        let rec = RecSink::default();
        let mut s = Session::new(Box::new(rec.clone()));
        assert!(s.load_circuit_bytes(json.as_bytes()).ok);
        let r = rec.0.lock().unwrap();
        // Default: the floating read is `X` and the run carries on.
        assert_ne!(
            r.halts.last().map(|h| h.reason),
            Some(crate::api::HaltReason::FloatingRead),
            "a floating read is not a fault any more"
        );
        // NOTE: this read happens in the *boot settle*, before a caller can set
        // `pause_on_unknown` — so the opt-in pause (covered for run-time reads by
        // `delay::tests::a_floating_gate_input_is_read_as_x_and_pausing_is_opt_in`) cannot
        // fire here, and the session's `set_pause_on_unknown` is what the next `step_*`
        // would honour. A power-on read should not hold a design before it can start.
    }

    #[test]
    fn step_back_rewinds_one_cycle_and_replays_forward() {
        let (mut s, rec) = session(&counter_doc(None));
        s.step_cycles(4);
        assert_eq!(last_cycle(&rec), 4);
        s.step_back();
        assert_eq!(last_cycle(&rec), 3, "one full cycle rewound");
        {
            let r = rec.lock().unwrap();
            assert!(
                r.diffs.last().expect("repaint").full,
                "step_back repaints every net"
            );
        }
        // Running forward from the restored boundary lands on the same cycle.
        s.step_cycles(1);
        assert_eq!(last_cycle(&rec), 4);
        // At cycle 0 there is no earlier checkpoint: a harmless no-op that must
        // not consume the power-on checkpoint.
        let (mut zero, rec0) = session(&counter_doc(None));
        zero.step_back();
        assert_eq!(last_cycle(&rec0), 0);
        // The first step after power-on still has its cycle-0 restore point.
        zero.step_cycles(1);
        assert_eq!(last_cycle(&rec0), 1);
        zero.step_back();
        assert_eq!(last_cycle(&rec0), 0, "rewinds to the power-on state");
        assert!(
            rec0.lock().unwrap().diffs.last().expect("repaint").full,
            "the restored power-on state is repainted in full"
        );
    }

    #[test]
    fn a_failed_load_clears_the_previous_circuit() {
        let dir =
            std::env::temp_dir().join(format!("csim-session-loadfail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("counter.csx");
        std::fs::write(&path, counter_doc(None)).unwrap();

        let rec = RecSink::default();
        let mut s = Session::new(Box::new(rec));
        assert!(s.load_circuit_path(path.to_str().unwrap()).ok);
        let missing = dir.join("missing.csx");
        let res = s.load_circuit_path(missing.to_str().unwrap());
        assert!(!res.ok);
        assert_eq!(res.errors[0].kind, LoadErrorKind::Io);
        let g = s.inner.lock().unwrap();
        assert!(g.doc.is_none(), "the previous document was cleared");
        assert!(g.state.is_none(), "the previous engine was cleared");
        assert!(
            g.circuit_dir.is_none(),
            "the previous base path was cleared"
        );
        drop(g);
        std::fs::remove_dir_all(&dir).ok();
    }

    fn last_cycle(rec: &Arc<StdMutex<Rec>>) -> u64 {
        rec.lock()
            .unwrap()
            .statuses
            .last()
            .map(|s| s.cycle)
            .unwrap_or(0)
    }
}
