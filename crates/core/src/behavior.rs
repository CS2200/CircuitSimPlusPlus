//! Component behaviors (DESIGN.md §6; BACKEND.md task B4).
//!
//! A [`Behavior`] couples a component's *function* (zero-delay evaluation
//! over [`Value`]s) with its *timing parameters* (consumed by the
//! delay-aware engine, task B6) and, for stateful components, its stored
//! state (register value, memory words).
//!
//! Behaviors are constructed from the typed [`CompConfig`] produced by
//! `components::config` — attribute parsing lives in exactly one place
//! (`components::analyze`), so interface and behavior can never drift.
//!
//! ## Pin-order invariant
//!
//! `eval`/`rising_edge` take the component's **input** pins in
//! pin-signature order (`components::pin_sigs` filtered to `dir == In`)
//! and return **output** pin values in pin-signature order (`dir == Out`).
//! Splitters and resistors are the exception — all their pins are
//! bidirectional; see [`Behavior::eval_splitter`] / [`Behavior::eval_resistor`].
//!
//! ## The floating-consume rule (DESIGN.md §4.1)
//!
//! Consuming a floating (`Z`) value is a simulation-halting error. What
//! counts as *consuming* is defined per component (the strict reading the
//! team approved, D3):
//!
//! | Component | Consumes |
//! |---|---|
//! | gates (incl. not/buffer) | every input |
//! | controlled buffer | `en` always; `in` only while `en ≠ 0` |
//! | mux | `sel` always; the selected data input (all of them if `sel` is X) |
//! | demux / decoder | all inputs |
//! | priority decoder | its input lines, while `en_in` is enabled; `en_in` **never** consumes, so an unconnected enable means enabled rather than a floating-read halt (DESIGN.md §6) |
//! | transistor | `in` only while `gate` is a driven `1`; `gate` consumed conservatively |
//! | arithmetic | all inputs |
//! | register | `en` and `rst` always; `d` only when `en ≠ 0` and `rst ≠ 1`. `rst` is *also* read combinationally (level-sensitive reset, below) |
//! | RAM | `addr` continuously (async read); `we`/`rst` at the edge (`din` only when `we ≠ 0`; a floating `rst` halts; reset clears to 0). `rst` is *also* level-sensitive (below) |
//! | ROM | `addr` continuously |
//! | pin / probe / LED / hex display | **nothing** — they *observe*; an idle bus displaying as `Z` is legal (§4.1) |
//! | splitter | **nothing** — it is plumbing; `Z`/`X` flow through to the eventual consumer |
//! | resistor | **nothing** — passive pull; a floating destination is driven, an active destination is left alone |
//! | tunnel | **nothing** — its two pins are a zero-delay short |
//!
//! When a control input is X (mux select, buffer enable, register enable,
//! RAM write-enable), behaviors consume *conservatively* —
//! any input that could affect the output is consumed.
//!
//! ## Documented semantics decisions (flagged for review)
//!
//! - **A register's reset is level-sensitive and asynchronous** (CE's
//!   `Register.valueChanged`): while `rst` is an exact `1` the register holds
//!   `0` — output *and* stored value — immediately, with priority over the
//!   clock, not only at the next rising edge. That is what lets a design use
//!   `rst` as a pipeline flush: the buffer is cleared *within* the cycle, before
//!   the next buffer can latch the instruction in flight (this is the fix for
//!   the `wrong-value` rows that wrote back the instruction after `halt`). A RAM
//!   is the same (`RAM.java`'s `PORT_CLEAR`): the clear port clears every word
//!   the moment it asserts. Restarting a whole circuit is still the session's
//!   job (`sim_reset`, which also re-applies memory autoload).
//! - **Registers and RAM power on at 0** (contents/autoload aside), not X
//!   — matches legacy CircuitSim and keeps grading deterministic.
//! - **RAM addressing:** `depth` is required to be a power of two at load
//!   (validation), so the `addr` pin's width exactly covers `0..depth`.
//!   The defensive past-end path (reads `Z`, writes drop) remains for the
//!   `depth = 1` corner (a 1-bit address can still name word 1) and the
//!   lenient post-validation path. A write with `X` in the address is
//!   dropped (target unknown).
//! - **An unknown address leaves a memory *inert* (drives all-`Z`).** CE's
//!   `ROM.valueChanged` pushes a fresh `new WireValue(dataBits)` — all `Z` — when
//!   the address is not a valid value, and `RAM.valueChanged` pushes `noValue` the
//!   same way. Driving `X` instead is not equivalent on a **shared bus**: an `X`
//!   beats a definite value in the net merge, so one addressed-off ROM would
//!   poison every stage's microcode word, where CE's `Z` lets the active stage
//!   own the bus. (`csxtrans`'s `_PROPAGATES_PINS` leaves a memory's `addr`
//!   undriven for exactly this reason.)

//! - **Divide by zero** → quotient and remainder are `X` (honest
//!   "unknown", and it cannot corrupt state — it propagates).
//! - **Mux with X select** outputs the data value if all data inputs are
//!   equal, else `X` (the classic three-valued-logic rule).
//!
//! ## What a behavior is *not* responsible for
//!
//! Every behavior here is a pure function of its inputs, so no behavior can
//! break a tie between two parts that commit at the same instant — and none
//! may try: a per-component "prefer 0" would be a model decision made in the
//! wrong place, and it would make the same circuit behave differently
//! depending on who wrote the gate. Ordering, including the deterministic
//! tie-break for a symmetric settle in a feedback loop, belongs to the
//! event engine and is stated there (`delay.rs`, "Same-timestamp
//! tie-break": propagation before commit, and only for a part *on* a cycle).

use serde_json::{Map, Value as Json};

use crate::components::{index_bits, CompConfig, CompKind, ExtendMode, GateOp, ShiftMode};
use crate::value::{Bit, Value};

/// A floating (`Z`) value reached a consumer that requires a driven value
/// (DESIGN.md §4.1). The engine wraps this with the component's identity
/// (`FlatComp::origin`) and halts with `HaltReason::FloatingRead`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("floating (Z) value consumed at pin '{pin}'")]
pub struct FloatingRead {
    /// Name of the consuming pin (matches `components::pin_sigs`).
    pub pin: String,
}

impl FloatingRead {
    fn at(pin: impl Into<String>) -> Self {
        FloatingRead { pin: pin.into() }
    }
}

/// Timing parameters the delay-aware engine (task B6) reads from a
/// behavior. All values in the delay table's units (ns).
///
/// - `prop`: combinational propagation delay; for state elements, clk→Q.
/// - `setup` / `hold`: register and RAM write discipline (§4.3).
/// - `access`: RAM/ROM read settling time.
///
/// Values come from the published delay table named by
/// `settings.delayTable` (task B7, [`crate::timing_table`]) — timing is
/// unit-wide, never a per-instance override.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Timing {
    /// Combinational propagation delay; clk→Q for state elements.
    pub prop: u64,
    /// Setup time: data must be stable this long before the clock edge.
    pub setup: u64,
    /// Hold time: data must remain stable this long after the clock edge.
    pub hold: u64,
    /// RAM/ROM asynchronous read settling time.
    pub access: u64,
}

/// Consume check: a pin that requires a driven value (module docs).
fn consume(v: &Value, pin: impl Into<String>) -> Result<(), FloatingRead> {
    if v.has_z() {
        Err(FloatingRead::at(pin))
    } else {
        Ok(())
    }
}

/// All inputs known? (Arithmetic produces all-X outputs otherwise.)
fn all_known(ins: &[&Value]) -> bool {
    ins.iter().all(|v| v.is_fully_known())
}

/// Bit 0 as a control signal. `Z` never reaches here (consumed first).
fn ctl(v: &Value) -> Bit {
    debug_assert!(!v.has_z(), "control value still floating after consume");
    v.bit(0)
}

/// Component behavior: kind (config + state). Construct via
/// [`Behavior::from_type_attrs`]; evaluate via [`Behavior::eval`].
#[derive(Debug, Clone)]
pub struct Behavior {
    kind: BehaviorKind,
}

#[derive(Debug, Clone)]
enum BehaviorKind {
    Not,
    Buffer,
    Gate {
        op: GateOp,
        bitsize: u32,
        /// Input bubbles (`negate` attr): these input indices are inverted before the
        /// gate function is applied.
        negate: Vec<u32>,
    },
    /// Transistor / pass gate (`wiring.transistor`): the controlled buffer's
    /// behaviour with a `gate` control, so a halt names the pin the part has.
    Transistor {
        /// Data width in bits.
        bitsize: u32,
    },
    /// Pull resistor (`wiring.resistor`): a two-terminal passive. Unlike a
    /// splitter it is not a bus plumbing rule; both sides simply follow the
    /// other side when that side has a real drive.
    Resistor {
        /// Width in bits.
        bitsize: u32,
    },
    ControlledBuffer {
        bitsize: u32,
    },
    /// Root-circuit pin. Input pins hold the driven (poked) value; output
    /// pins are pure observation points (their value lives on the net).
    Pin {
        is_output: bool,
        value: Value,
    },
    Constant {
        value: Value,
    },
    Clock {
        phase: bool,
    },
    Splitter {
        splits: Vec<(String, Vec<u32>)>,
        bus_width: u32,
    },
    Probe,
    /// Breakpoint (UI_OVERHAUL §90): a watcher, not a part of the logic.
    /// It evaluates to nothing at all; the *engine* is what acts on it,
    /// comparing a delivery against `value` (`delay.rs`'s `react`).
    Breakpoint {
        /// The watched value; its width is the `in` pin's width.
        value: Value,
    },
    Mux {
        bitsize: u32,
        select_bits: u32,
    },
    Demux {
        bitsize: u32,
        select_bits: u32,
    },
    Decoder {
        input_bits: u32,
    },
    /// Priority encoder (the `plexers.priority-decoder` tile): highest
    /// asserted input line → its binary index, plus a `valid` flag.
    PriorityDecoder {
        input_bits: u32,
    },
    Adder {
        bitsize: u32,
    },
    Subtractor {
        bitsize: u32,
    },
    Multiplier {
        bitsize: u32,
    },
    Divider {
        bitsize: u32,
    },
    Comparator {
        /// 2's complement, CE's default (`ComparatorPeer.USE_SIGNED_COMPARE`).
        signed: bool,
    },
    Negator,
    Shifter {
        mode: ShiftMode,
    },
    BitExtender {
        out_bits: u32,
        mode: ExtendMode,
    },
    Register {
        state: Value,
    },
    Ram {
        bitsize: u32,
        words: Vec<Value>,
        autoload: Option<String>,
    },
    Rom {
        bitsize: u32,
        words: Vec<Value>,
        autoload: Option<String>,
    },
    Button {
        pressed: bool,
    },
    Led,
    HexDisplay,
    /// Text annotation (`misc.text`): a label with no pins. Inert — it exists
    /// only so every flattened component has a behavior built for it.
    Text,
}

/// Initialize memory words from an optional embedded `rle-hex-v1` image;
/// **missing words are `X`** (docs/format-v2.md §9): real RAM has no defined
/// power-on contents, so a word no image defines and no write touches is
/// unknown. Anything the image does define is defined, explicitly including a
/// zero. Never panics: post-validation a malformed image is impossible, and
/// oversized words are masked (validation flags them first — see components.rs's
/// contents check).
fn init_words(bitsize: u32, depth: u32, contents: &Option<String>) -> Vec<Value> {
    let mut words = Vec::with_capacity(depth as usize);
    if let Some(image) = contents {
        if let Ok(raw) = crate::format::rle::parse(image, depth as usize) {
            for w in raw {
                // Mask, never panic: `from_u64` asserts fit, and an
                // unvalidated path (engine built by hand) must not crash.
                words.push(Value::from_u64(
                    bitsize,
                    if bitsize >= 64 {
                        w
                    } else {
                        w & ((1u64 << bitsize) - 1)
                    },
                ));
            }
        }
    }
    words.resize(depth as usize, Value::x(bitsize));
    words
}

impl Behavior {
    /// Build the behavior for a typed component configuration. Returns
    /// `None` for `subcircuit` — subcircuits are inlined at netlist build
    /// (task B3), so a flattened design never contains one.
    pub fn new(cfg: &CompConfig) -> Option<Behavior> {
        let kind = match &cfg.kind {
            CompKind::Not { .. } => BehaviorKind::Not,
            CompKind::Buffer { .. } => BehaviorKind::Buffer,
            CompKind::Gate {
                op,
                bitsize,
                negate,
                ..
            } => BehaviorKind::Gate {
                op: *op,
                bitsize: *bitsize,
                negate: negate.clone(),
            },
            CompKind::Transistor { bitsize } => BehaviorKind::Transistor { bitsize: *bitsize },
            CompKind::Resistor { bitsize } => BehaviorKind::Resistor { bitsize: *bitsize },
            CompKind::ControlledBuffer { bitsize } => {
                BehaviorKind::ControlledBuffer { bitsize: *bitsize }
            }
            CompKind::Pin { bitsize, is_output } => BehaviorKind::Pin {
                is_output: *is_output,
                value: Value::zero(*bitsize),
            },
            CompKind::Constant { value, .. } => BehaviorKind::Constant { value: *value },
            CompKind::Clock => BehaviorKind::Clock { phase: false },
            CompKind::Splitter { splits, bus_width } => BehaviorKind::Splitter {
                splits: splits.clone(),
                bus_width: *bus_width,
            },
            CompKind::Probe { .. } => BehaviorKind::Probe,
            CompKind::Breakpoint { value } => BehaviorKind::Breakpoint { value: *value },
            CompKind::Mux {
                bitsize,
                select_bits,
            } => BehaviorKind::Mux {
                bitsize: *bitsize,
                select_bits: *select_bits,
            },
            CompKind::Demux {
                bitsize,
                select_bits,
            } => BehaviorKind::Demux {
                bitsize: *bitsize,
                select_bits: *select_bits,
            },
            CompKind::Decoder { input_bits } => BehaviorKind::Decoder {
                input_bits: *input_bits,
            },
            CompKind::PriorityDecoder { input_bits } => BehaviorKind::PriorityDecoder {
                input_bits: *input_bits,
            },
            CompKind::Adder { bitsize } => BehaviorKind::Adder { bitsize: *bitsize },
            CompKind::Subtractor { bitsize } => BehaviorKind::Subtractor { bitsize: *bitsize },
            CompKind::Multiplier { bitsize } => BehaviorKind::Multiplier { bitsize: *bitsize },
            CompKind::Divider { bitsize } => BehaviorKind::Divider { bitsize: *bitsize },
            CompKind::Comparator { signed, .. } => BehaviorKind::Comparator { signed: *signed },
            CompKind::Negator { .. } => BehaviorKind::Negator,
            CompKind::Shifter { mode, .. } => BehaviorKind::Shifter { mode: *mode },
            CompKind::BitExtender { out_bits, mode, .. } => BehaviorKind::BitExtender {
                out_bits: *out_bits,
                mode: *mode,
            },
            CompKind::Register { bitsize } => BehaviorKind::Register {
                state: Value::zero(*bitsize),
            },
            CompKind::Ram {
                bitsize,
                depth,
                autoload,
                contents,
            } => BehaviorKind::Ram {
                bitsize: *bitsize,
                words: init_words(*bitsize, *depth, contents),
                autoload: autoload.clone(),
            },
            CompKind::Rom {
                bitsize,
                depth,
                autoload,
                contents,
            } => BehaviorKind::Rom {
                bitsize: *bitsize,
                words: init_words(*bitsize, *depth, contents),
                autoload: autoload.clone(),
            },
            CompKind::Button => BehaviorKind::Button { pressed: false },
            CompKind::Led => BehaviorKind::Led,
            CompKind::HexDisplay { .. } => BehaviorKind::HexDisplay,
            // A text annotation has no pins and no behavior — but every
            // flattened component needs a behavior, so it gets an inert one
            // (it used to return None, which failed the whole load).
            CompKind::Text => BehaviorKind::Text,
            // Tunnel ports are pure connectivity and dissolve into the netlist;
            // they never become a behavioral component.
            CompKind::Tunnel { .. } => return None,
            CompKind::Subcircuit { .. } => return None,
        };
        Some(Behavior { kind })
    }

    /// True for components with clocked state (register, RAM) — the
    /// engines' cut points (DESIGN.md §4.2).
    pub fn is_clocked(&self) -> bool {
        matches!(
            self.kind,
            BehaviorKind::Register { .. } | BehaviorKind::Ram { .. }
        )
    }

    /// True for the splitter (bidirectional; evaluated via
    /// [`Behavior::eval_splitter`], not `eval`).
    pub fn is_splitter(&self) -> bool {
        matches!(self.kind, BehaviorKind::Splitter { .. })
    }

    /// True for the two-terminal passive (bidirectional; evaluated via
    /// [`Behavior::eval_resistor`]).
    pub fn is_resistor(&self) -> bool {
        matches!(self.kind, BehaviorKind::Resistor { .. })
    }

    /// True for a component whose pins resolve a net from both directions.
    pub fn is_bidirectional(&self) -> bool {
        self.is_splitter() || self.is_resistor()
    }

    /// The value a breakpoint watches, if this behavior is one. The engine
    /// asks per delivered value (`delay.rs`'s `react`), so this is the one
    /// place the "is it a breakpoint" question is answered.
    pub fn breakpoint_value(&self) -> Option<&Value> {
        match &self.kind {
            BehaviorKind::Breakpoint { value } => Some(value),
            _ => None,
        }
    }

    /// Combinational evaluation: input pin values (pin-signature order
    /// among `In` pins) → output pin values (order among `Out` pins).
    /// Pure — never mutates state. Errors per the floating-consume rule
    /// (module docs).
    pub fn eval(&self, ins: &[&Value]) -> Result<Vec<Value>, FloatingRead> {
        self.eval_with(ins, false)
    }

    /// [`eval`] under the `compat` diagnostic. CircuitSim has **no `X` at all**, so any
    /// `X` this engine produces is a divergence from CE by construction; the parts whose
    /// `valueChanged` turns an *invalid* input into all-`Z` therefore need to be told
    /// which mode they are in. Production keeps strict `X` propagation (the module
    /// header's rule); only `compat` mirrors CE.
    pub fn eval_with(&self, ins: &[&Value], compat: bool) -> Result<Vec<Value>, FloatingRead> {
        match &self.kind {
            BehaviorKind::Not => {
                consume(ins[0], "in")?;
                Ok(vec![ins[0].not()])
            }
            BehaviorKind::Buffer => {
                consume(ins[0], "in")?;
                Ok(vec![*ins[0]])
            }
            BehaviorKind::Gate {
                op,
                bitsize,
                negate,
            } => {
                for (i, v) in ins.iter().enumerate() {
                    consume(v, format!("in{i}"))?;
                }
                let (base, invert) = op.base();
                let mut acc = match base {
                    GateOp::And => Value::all_ones(*bitsize),
                    _ => Value::zero(*bitsize),
                };
                for (i, v) in ins.iter().enumerate() {
                    // A bubbled input is inverted *before* the function runs, exactly as
                    // CE draws it — so a gate with all inputs bubbled is its dual.
                    let bubbled = if negate.contains(&(i as u32)) {
                        v.not()
                    } else {
                        *(*v)
                    };
                    acc = match base {
                        GateOp::And => acc.and(&bubbled),
                        GateOp::Or => acc.or(&bubbled),
                        _ => acc.xor(&bubbled),
                    };
                }
                if invert {
                    acc = acc.not();
                }
                Ok(vec![acc])
            }
            BehaviorKind::Transistor { bitsize } => {
                // A pass gate. `gate` is the control — and its NAME is what a
                // halt reports, which is why this is not the buffer's arm.
                let (data, gate) = (ins[0], ins[1]);
                match gate.bit(0) {
                    Bit::Z => Ok(vec![Value::z(*bitsize)]),
                    Bit::Zero => Ok(vec![Value::z(*bitsize)]),
                    Bit::One => {
                        consume(data, "in")?;
                        Ok(vec![*data])
                    }
                    // gate = X: it might be conducting — consume the data
                    // conservatively, output unknown.
                    _ => {
                        consume(data, "in")?;
                        Ok(vec![Value::x(*bitsize)])
                    }
                }
            }
            BehaviorKind::ControlledBuffer { bitsize } => {
                let (data, en) = (ins[0], ins[1]);
                match en.bit(0) {
                    Bit::Zero | Bit::Z => Ok(vec![Value::z(*bitsize)]),
                    Bit::One => {
                        consume(data, "in")?;
                        Ok(vec![*data])
                    }
                    // en = X: the driver might be enabled — consume data
                    // conservatively, output unknown.
                    _ => {
                        consume(data, "in")?;
                        Ok(vec![Value::x(*bitsize)])
                    }
                }
            }
            BehaviorKind::Pin { is_output, value } => {
                if *is_output {
                    Ok(vec![]) // observation point
                } else {
                    Ok(vec![*value])
                }
            }
            BehaviorKind::Constant { value } => Ok(vec![*value]),
            BehaviorKind::Clock { phase } => Ok(vec![Value::from_u64(1, u64::from(*phase))]),
            BehaviorKind::Splitter { .. } => {
                unreachable!("splitters evaluate via eval_splitter (bidirectional pins)")
            }
            BehaviorKind::Resistor { .. } => {
                unreachable!("resistors evaluate via eval_resistor (bidirectional pins)")
            }
            BehaviorKind::Probe
            | BehaviorKind::Breakpoint { .. }
            | BehaviorKind::Led
            | BehaviorKind::HexDisplay
            | BehaviorKind::Text => Ok(vec![]),
            BehaviorKind::Mux {
                bitsize,
                select_bits,
            } => {
                let n = 1usize << select_bits;
                let (data, sel) = (ins[..n].to_vec(), ins[n]);
                consume(sel, "sel")?;
                if sel.is_fully_known() {
                    let i = sel.to_u64().expect("select fits in u64") as usize;
                    consume(data[i], format!("in{i}"))?;
                    Ok(vec![*data[i]])
                } else {
                    // X select: any input might be selected — consume all.
                    for (i, v) in data.iter().enumerate() {
                        consume(v, format!("in{i}"))?;
                    }
                    // CE's `Multiplexer.valueChanged` drives `new WireValue(bitSize)`
                    // — all-`Z` — when the select is not a valid value.
                    if compat {
                        return Ok(vec![Value::z(*bitsize)]);
                    }
                    if data.iter().all(|v| v == &data[0]) {
                        Ok(vec![*data[0]])
                    } else {
                        Ok(vec![Value::x(*bitsize)])
                    }
                }
            }
            BehaviorKind::Demux {
                bitsize,
                select_bits,
            } => {
                let (data, sel) = (ins[0], ins[1]);
                consume(data, "in")?;
                consume(sel, "sel")?;
                let n = 1usize << select_bits;
                if sel.is_fully_known() {
                    let i = sel.to_u64().expect("select fits in u64") as usize;
                    let mut outs = vec![Value::zero(*bitsize); n];
                    outs[i] = *data;
                    Ok(outs)
                } else if compat {
                    // CE's `Demultiplexer`: an invalid select pushes all-`Z` on every
                    // output (`new WireValue(getBitSize())`).
                    Ok(vec![Value::z(*bitsize); n])
                } else {
                    Ok(vec![Value::x(*bitsize); n])
                }
            }
            BehaviorKind::Decoder { input_bits } => {
                let input = ins[0];
                consume(input, "in")?;
                let n = 1usize << input_bits;
                if input.is_fully_known() {
                    let i = input.to_u64().expect("input fits in u64") as usize;
                    let mut outs = vec![Value::zero(1); n];
                    outs[i] = Value::from_u64(1, 1);
                    Ok(outs)
                } else {
                    Ok(vec![Value::x(1); n])
                }
            }
            BehaviorKind::PriorityDecoder { input_bits } => {
                let n = *input_bits as usize;
                let lines = &ins[..n];
                let out_bits = index_bits(*input_bits);
                // CircuitSim CE's enable chain.  A stage answers only while it is
                // enabled, and pulls `en_out` low so later stages in the cascade stay
                // quiet; a stage that is enabled but finds nothing raises `en_out` for
                // the next stage.
                //
                // An *unconnected* enable reads `Z`, which is treated as enabled — the
                // one deliberate divergence from CE, whose enable field simply starts at
                // 0, so a freshly placed encoder would be dead until something drove it.
                // A driven 0 still disables, and `X` is conservative.
                let enabled = match ins[n].bit(0) {
                    Bit::One | Bit::Z => true,
                    Bit::Zero => false,
                    Bit::X => {
                        return Ok(vec![Value::x(out_bits), Value::x(1), Value::x(1)]);
                    }
                };
                if !enabled {
                    // Disabled: no index, no group signal, and nothing to pass on. The
                    // index is **`Z`** (no drive), not `X`: CE's `PriorityEncoder.valueChanged`
                    // pushes `new WireValue(bitSize, State.Z)` here — an `X` would *drive* the
                    // net and contend with whatever else is on it.
                    return Ok(vec![Value::z(out_bits), Value::zero(1), Value::zero(1)]);
                }
                // Every line can affect the index or `valid`, so all consume — but only
                // while the stage is listening, like a mux's selected input.
                for (i, v) in lines.iter().enumerate() {
                    consume(v, format!("in{i}"))?;
                }
                // Highest asserted line wins. An X on a line of higher priority than any
                // known 1 leaves the result unknown.
                let mut chosen = None;
                let mut unknown = false;
                for i in (0..n).rev() {
                    match lines[i].bit(0) {
                        Bit::One => {
                            chosen = Some(i);
                            break;
                        }
                        Bit::X => {
                            unknown = true;
                            break;
                        }
                        Bit::Zero | Bit::Z => {}
                    }
                }
                if unknown {
                    return Ok(vec![Value::x(out_bits), Value::x(1), Value::x(1)]);
                }
                match chosen {
                    // A hit: the index, `valid` (CE's Group Signal) high, and `en_out`
                    // low so the rest of the cascade defers to this stage.
                    Some(i) => Ok(vec![
                        Value::from_u64(out_bits, i as u64),
                        Value::from_u64(1, 1),
                        Value::zero(1),
                    ]),
                    // Nothing asserted: no index, `valid` low, and `en_out` high: "nothing
                    // here, ask the next stage". The index is **`Z`**, as CE pushes it
                    // (`PriorityEncoder.valueChanged`, the `highest == -1` branch) — no drive,
                    // so the value belongs to the rest of the net. `valid` is how a consumer
                    // knows there was no hit.
                    None => Ok(vec![
                        Value::z(out_bits),
                        Value::zero(1),
                        Value::from_u64(1, 1),
                    ]),
                }
            }
            BehaviorKind::Adder { bitsize } => {
                for (v, name) in ins.iter().zip(["a", "b", "cin"]) {
                    consume(v, name)?;
                }
                if all_known(ins) {
                    let (sum, cout) = ins[0].add(ins[1], ctl(ins[2]) == Bit::One);
                    Ok(vec![sum, cout])
                } else {
                    Ok(vec![Value::x(*bitsize), Value::x(1)])
                }
            }
            BehaviorKind::Subtractor { bitsize } => {
                for (v, name) in ins.iter().zip(["a", "b", "bin"]) {
                    consume(v, name)?;
                }
                if all_known(ins) {
                    let (diff, bout) = ins[0].sub(ins[1], ctl(ins[2]) == Bit::One);
                    Ok(vec![diff, bout])
                } else {
                    Ok(vec![Value::x(*bitsize), Value::x(1)])
                }
            }
            BehaviorKind::Multiplier { bitsize } => {
                for (v, name) in ins.iter().zip(["a", "b"]) {
                    consume(v, name)?;
                }
                if all_known(ins) {
                    Ok(vec![ins[0].mul(ins[1])])
                } else {
                    Ok(vec![Value::x(2 * bitsize)])
                }
            }
            BehaviorKind::Divider { bitsize } => {
                for (v, name) in ins.iter().zip(["a", "b"]) {
                    consume(v, name)?;
                }
                if !all_known(ins) {
                    return Ok(vec![Value::x(*bitsize), Value::x(*bitsize)]);
                }
                match ins[0].div_rem(ins[1]) {
                    Some((q, r)) => Ok(vec![q, r]),
                    // Divide by zero → unknown (documented, module header).
                    None => Ok(vec![Value::x(*bitsize), Value::x(*bitsize)]),
                }
            }
            BehaviorKind::Comparator { signed } => {
                for (v, name) in ins.iter().zip(["a", "b"]) {
                    consume(v, name)?;
                }
                let order = if *signed {
                    ins[0].compare_signed(ins[1])
                } else {
                    ins[0].compare(ins[1])
                };
                Ok(match order {
                    Some(std::cmp::Ordering::Less) => vec![one(), zero(), zero()],
                    Some(std::cmp::Ordering::Equal) => vec![zero(), one(), zero()],
                    Some(std::cmp::Ordering::Greater) => vec![zero(), zero(), one()],
                    None => vec![Value::x(1), Value::x(1), Value::x(1)],
                })
            }
            BehaviorKind::Negator => {
                consume(ins[0], "in")?;
                Ok(vec![ins[0].neg()])
            }
            BehaviorKind::Shifter { mode } => {
                consume(ins[0], "in")?;
                consume(ins[1], "amt")?;
                if all_known(ins) {
                    let n = ins[1].to_u64().expect("shift amount fits in u64") as u32;
                    Ok(vec![match mode {
                        ShiftMode::LogicalLeft => ins[0].shl(n),
                        ShiftMode::LogicalRight => ins[0].shr(n),
                        ShiftMode::ArithRight => ins[0].sar(n),
                        ShiftMode::RotateLeft => ins[0].rotl(n),
                        ShiftMode::RotateRight => ins[0].rotr(n),
                    }])
                } else {
                    Ok(vec![Value::x(ins[0].width())])
                }
            }
            BehaviorKind::BitExtender { out_bits, mode } => {
                consume(ins[0], "in")?;
                Ok(vec![match mode {
                    ExtendMode::Zero => ins[0].zero_extend(*out_bits),
                    // CE's `ONE`: fill bits `inBits..outBits` with 1, ignoring the input
                    // (`BitExtender.valueChanged`'s `case ONE`). The low `inBits` are just
                    // the zero-extended input.
                    ExtendMode::One => {
                        let in_bits = ins[0].width();
                        Value::from_bits_iter(
                            *out_bits,
                            (0..*out_bits).map(|i| {
                                if i >= in_bits {
                                    Bit::One
                                } else {
                                    ins[0].bit(i)
                                }
                            }),
                        )
                    }
                    ExtendMode::Sign => ins[0].sign_extend(*out_bits),
                }])
            }
            // CE's `Register.valueChanged` makes the reset **level-sensitive and
            // asynchronous**: while `ZERO` is an exact `1` it pushes `0` to the output
            // immediately, with priority over the clock — so `q` is forced low *within*
            // the cycle rather than waiting for the next edge. A design leans on this when
            // it uses `rst` as a pipeline flush: the buffer register is cleared before the
            // next buffer can latch it, so the in-flight instruction dies instead of
            // writing back. Only an exact `1` resets (CE tests `== State.ONE`); an `X`/`Z`
            // reset does not — and for a converted design the transpiler writes a driven
            // value in, so that is only the hand-written-doc edge case.
            BehaviorKind::Register { state } => match ins.get(3).map(|rst| rst.bit(0)) {
                Some(Bit::One) => Ok(vec![Value::zero(state.width())]),
                _ => Ok(vec![*state]),
            },
            BehaviorKind::Ram { bitsize, words, .. } => {
                let addr = ins[0];
                consume(addr, "addr")?;
                Ok(vec![match addr.to_u64() {
                    Some(a) if (a as usize) < words.len() => words[a as usize],
                    // X in the address, or past-end address (non-power-of-2
                    // depth): data unknown (documented, module header).
                    _ => Value::x(*bitsize),
                }])
            }
            BehaviorKind::Rom { bitsize, words, .. } => {
                let addr = ins[0];
                consume(addr, "addr")?;
                Ok(vec![match addr.to_u64() {
                    Some(a) if (a as usize) < words.len() => words[a as usize],
                    // An address that is unknown or past the end leaves the ROM **inert**:
                    // CE's `ROM.valueChanged` pushes `new WireValue(dataBits)` — all `Z` —
                    // so it drives nothing and a shared microcode bus stays owned by the
                    // active stage. Driving `X` here would *poison* that bus (an `X` beats a
                    // definite value in the merge), which the `ce-propagates` converter rule
                    // relies on this not doing.
                    _ => Value::z(*bitsize),
                }])
            }
            BehaviorKind::Button { pressed } => Ok(vec![Value::from_u64(1, u64::from(*pressed))]),
        }
    }

    /// Rising clock edge: latch/write for clocked components (register,
    /// RAM); no-op for everything else. Consumes control inputs per the
    /// module-header table. The engine calls this only when it observed a
    /// 0→1 transition on the `clk` net.
    pub fn rising_edge(&mut self, ins: &[&Value]) -> Result<(), FloatingRead> {
        self.rising_edge_inner(ins, false)
    }

    /// `compat`'s edge (docs/bugs.md, "`compat` and the last four corpus rows"): the same
    /// as [`rising_edge`] except that a floating **data** pin is *latched* rather than
    /// consumed. CE's `Register.valueChanged` pushes `state.getLastReceived(PORT_IN)`
    /// verbatim, so a `Z` data input leaves a CE register holding `Z` — and CE's consumers
    /// then apply their own rules to it (`isValidValue()` drives all-`Z`; a gate reads `Z`
    /// as `0`). Promoting it to `X` instead is unrecoverable: the diagnostic only ever
    /// intervenes on a `Z` read, and `X` is not `Z`.
    pub fn rising_edge_compat(&mut self, ins: &[&Value]) -> Result<(), FloatingRead> {
        self.rising_edge_inner(ins, true)
    }

    fn rising_edge_inner(&mut self, ins: &[&Value], latch_float: bool) -> Result<(), FloatingRead> {
        match &mut self.kind {
            BehaviorKind::Register { state } => {
                // Pin signature (input order): d, clk, en, rst. `clk` needs no
                // handling — the engine calls this on its 0→1 edge.
                let (d, en, rst) = (ins[0], ins[2], ins[3]);
                consume(en, "en")?;
                // The reset is consumed like **every** other input: the engine does not
                // decide what a floating control means — the *transpiler* writes CE's value
                // in (a converted old design carries an explicit driver, `rst` → 0, because
                // CE defines it). An unwired reset therefore reads `X` and the register
                // holds `X`, which is the honest answer: nobody said what it is. This used
                // to read `Z` as deasserted, which quietly made an engine rule
                // load-bearing for the converter.
                consume(rst, "rst")?;
                let rst_bit = ctl(rst);
                let w = state.width();
                match rst_bit {
                    // Synchronous reset wins over enable.
                    Bit::One => *state = Value::zero(w),
                    Bit::X => {
                        if ctl(en) != Bit::Zero && !latch_float {
                            consume(d, "d")?;
                        }
                        *state = Value::x(w);
                    }
                    _ => match ctl(en) {
                        Bit::One => {
                            if !latch_float {
                                consume(d, "d")?;
                            }
                            *state = *d;
                        }
                        Bit::X => {
                            if !latch_float {
                                consume(d, "d")?;
                            }
                            *state = Value::x(w);
                        }
                        _ => {} // hold
                    },
                }
                Ok(())
            }
            BehaviorKind::Ram { bitsize, words, .. } => {
                // Pin signature (input order): addr, din, we, clk, rst. `clk`
                // needs no handling here — the engine calls this on its 0→1 edge.
                let (addr, din, we, rst) = (ins[0], ins[1], ins[2], ins[4]);
                consume(we, "we")?;
                // Consumed like every other input (see the register above): a floating reset
                // is `X`, not a deasserted one, and a converted design carries the explicit
                // driver. A RAM that drives only we/clk is a design the transpiler has to
                // finish, not one the engine may guess about.
                consume(rst, "rst")?;
                let rst_bit = ctl(rst);
                match rst_bit {
                    // Synchronous reset: clears every word, and wins over a write.
                    Bit::One => {
                        for w in words.iter_mut() {
                            *w = Value::zero(*bitsize);
                        }
                        Ok(())
                    }
                    Bit::X => {
                        for w in words.iter_mut() {
                            *w = Value::x(*bitsize);
                        }
                        Ok(())
                    }
                    _ => match ctl(we) {
                        Bit::Zero => Ok(()),
                        we_bit => {
                            // CE's `RAM.valueChanged`: on a store it takes
                            // `getLastReceived(PORT_DATA)` and, *if that is not a valid
                            // value*, stores `WireValue.of(-1, dataBits)` — all ones, a
                            // definite value — rather than propagating the float. So
                            // `compat` stores all ones where production stores `X`.
                            if latch_float && din.has_z() {
                                if let Some(a) = addr.to_u64() {
                                    if (a as usize) < words.len() {
                                        words[a as usize] = Value::all_ones(*bitsize);
                                    }
                                }
                                return Ok(());
                            }
                            consume(din, "din")?;
                            // addr is already consumed continuously by eval
                            // (async read); a floating address halts there.
                            match addr.to_u64() {
                                Some(a) if (a as usize) < words.len() => {
                                    words[a as usize] = match we_bit {
                                        Bit::One => *din,
                                        // we = X: the write may have happened.
                                        _ => Value::x(*bitsize),
                                    };
                                }
                                // X address or past-end: write dropped
                                // (documented, module header).
                                _ => {}
                            }
                            Ok(())
                        }
                    },
                }
            }
            _ => Ok(()),
        }
    }

    /// The number of bus bits a splitter pin is mapped to (`None` for non-splitters and
    /// the bus pin). Used by the shape diagnostic to compare it with the pin's net width —
    /// CE builds each split output at the **port's** width (`Splitter.valueChanged`:
    /// `new WireValue(getPort(i).getLink().getBitSize())`), ours at the map length.
    /// The number of bus bits a splitter pin is mapped to (`None` for non-splitters and
    /// the bus pin). The shape diagnostic compares it with the pin's net width, because
    /// CE builds each split output at the **port's** width (`Splitter.valueChanged`:
    /// `new WireValue(getPort(i).getLink().getBitSize())`) while `eval_splitter` builds it
    /// at the map length — a difference that would be silenced wherever a split's net has
    /// a single driver, since `contention_merge` only asserts widths when there are two.
    pub fn split_map_len(&self, pin_index: usize) -> Option<usize> {
        match &self.kind {
            BehaviorKind::Splitter { splits, .. } if pin_index >= 1 => {
                splits.get(pin_index - 1).map(|(_, m)| m.len())
            }
            _ => None,
        }
    }

    /// Splitter resolution (bidirectional bus plumbing — not a gate).
    /// `nets[i]` is the value driven onto pin `i`'s net by *other*
    /// components (all-`Z` = nothing else drives); pin order is
    /// pin-signature order (`bus` first, then split pins sorted by name).
    /// Returns the value the splitter drives onto each pin's net; the
    /// engine merges those with the other drivers' contributions
    /// (`Value::contention_merge`), which is what makes a driven conflict
    /// show up as `X` on *both* sides of the short.
    ///
    /// Never errors: `Z` and `X` flow through to the eventual consumer.
    pub fn eval_splitter<T: AsRef<Value>>(&self, nets: &[T]) -> Vec<Value> {
        let BehaviorKind::Splitter { splits, bus_width } = &self.kind else {
            panic!("eval_splitter on non-splitter (engine bug)");
        };
        debug_assert_eq!(nets.len(), 1 + splits.len(), "splitter pin count");
        // A splitter is plumbing with TWO directions, and each side is driven by
        // the splitter only where it is the authority — which is exactly CircuitSim
        // CE's `Splitter.valueChanged`: on a bus change it pushes the *fanouts*
        // (from the bus's value); when a fanout changes it pushes the *bus* with
        // its own last bus value plus that fanout's bits, and its "own last bus
        // value" starts out `Z`, so it never re-asserts bus bits it does not own.
        //
        //  * bus drive  — only the bits an **externally driven** split claims (the
        //    assemble idiom: bus bits gathered from bits). Every other bit is `Z`:
        //    for the splitting idiom the bus already has its own writer, and a
        //    splitter that echoed the bus back became a second writer on a net it
        //    only taps. That echo is what put `X` on a converted CPU's instruction
        //    bus — the register drove it and the splitter disagreed, bit for bit,
        //    about a value it had merely read.
        //  * split drive — the bus's value (others' drive merged with what we
        //    assemble), for splits nothing else drives; a split that has a writer
        //    of its own keeps it.
        let bus = nets[0].as_ref();
        let n = *bus_width as usize;
        // A splitter bus is at most the format's widest part (<= 64 bits), so the two
        // per-evaluation scratch buffers live on the stack; the heap path exists only for
        // a width validation would have rejected anyway.
        let mut drive_stack = [Bit::Z; 64];
        let mut bits_stack = [Bit::Z; 64];
        let mut drive_heap: Vec<Bit>;
        let bits_heap: Vec<Bit>;
        // `bus_drive` is the value this splitter *drives* on the bus (only the bits an
        // externally driven split claims; everything else `Z`). `bus_bits` is the bus's
        // own received value, read once — the fanouts slice it (CE's `Splitter.valueChanged`
        // `PORT_JOINED` branch), rather than re-reading `bus.bit(bb)` per mapped bit.
        let (bus_drive, bus_bits): (&mut [Bit], &[Bit]) = if n <= 64 {
            for (i, slot) in bits_stack[..n].iter_mut().enumerate() {
                *slot = bus.bit(i as u32);
            }
            (&mut drive_stack[..n], &bits_stack[..n])
        } else {
            drive_heap = vec![Bit::Z; n];
            bits_heap = (0..*bus_width).map(|i| bus.bit(i)).collect();
            (&mut drive_heap[..], &bits_heap[..])
        };
        for (si, (_, map)) in splits.iter().enumerate() {
            let v = nets[1 + si].as_ref();
            if v.is_fully_z() {
                continue; // nothing else drives this split: the bus is the authority for its bits
            }
            for (j, &bus_bit) in map.iter().enumerate() {
                if bus_bit >= *bus_width {
                    continue; // lenient path (invalid splits) — validation reported it
                }
                let split_bit = if (j as u32) < v.width() {
                    v.bit(j as u32)
                } else {
                    Bit::Z
                };
                let at = bus_bit as usize;
                bus_drive[at] = merge_bit(bus_drive[at], split_bit);
            }
        }
        let mut out = Vec::with_capacity(nets.len());
        out.push(Value::from_bits(bus_drive));
        for (_, map) in splits.iter() {
            out.push(Value::from_bits_iter(
                map.len() as u32,
                map.iter().map(|&bb| {
                    if bb < *bus_width {
                        bus_bits[bb as usize]
                    } else {
                        Bit::Z
                    }
                }),
            ));
        }
        out
    }

    /// Passive pull resolution (two-terminal resistor). `nets[i]` is what
    /// *others* drive onto pin `i`'s net (all-`Z` = nothing). A side is driven
    /// by the resistor only when that destination side is otherwise floating;
    /// it copies the other side's value there. A side with a real driver is left
    /// alone, so a pull resistor never fights an active source and never poisons
    /// a shared supply rail. With both sides driven, the resistor drives nothing.
    pub fn eval_resistor<T: AsRef<Value>>(&self, nets: &[T]) -> Vec<Value> {
        let BehaviorKind::Resistor { bitsize } = &self.kind else {
            panic!("eval_resistor on non-resistor (engine bug)");
        };
        debug_assert_eq!(nets.len(), 2, "resistor pin count");
        let a = nets[0].as_ref();
        let b = nets[1].as_ref();
        let a_drive = if a.is_fully_z() {
            *b
        } else {
            Value::z(*bitsize)
        };
        let b_drive = if b.is_fully_z() {
            *a
        } else {
            Value::z(*bitsize)
        };
        vec![a_drive, b_drive]
    }

    /// CE's reading of a *floating* (`Z`) input on a consumed pin. `Some(v)` is the value
    /// CE reads that pin as (the engine substitutes it and re-evaluates); `None` means CE
    /// drives `Z` on every output of the part (its `valueChanged` bails — a comparator
    /// with an invalid input, or a gate whose every input bit is `Z`).
    ///
    /// Mirrors the transpiler's `_ce_coalesce_pin` table, each entry quoted from CE's own
    /// `valueChanged`. Used **only** by the engine's `compat` diagnostic mode — the
    /// production engine never invents a value, so the converter is what writes
    /// constants: a gate folds a `Z` bit as `0` (`Gate.valueChanged` compares against
    /// `State.ONE`); an `en` reads as set (`!= State.ZERO`); a controlled-buffer enable,
    /// `we`, `rst` or `clk` reads as clear (`== State.ONE` fails).
    ///
    /// A gate is **conditional** (`Gate.valueChanged`'s `isX`): a `Z` input bit behaves
    /// as `0` while another input bit is definite, and the gate drives `Z` when every
    /// input bit is `Z`. The all-`Z` case is handled exactly; a *bit-wise* mix (some
    /// input bits `Z` while others are definite) coalesces the whole pin to `0` — a
    /// documented approximation of this diagnostic, not of the production engine.
    pub fn z_compat(&self, pin: &str, value: &Value, inputs: &[&Value]) -> Option<Value> {
        match &self.kind {
            BehaviorKind::ControlledBuffer { .. } if pin == "en" => Some(value.z_to(Bit::Zero)),
            BehaviorKind::Register { .. } | BehaviorKind::Ram { .. } if pin == "en" => {
                Some(value.z_to(Bit::One))
            }
            BehaviorKind::Register { .. } | BehaviorKind::Ram { .. }
                if pin == "clk" || pin == "rst" =>
            {
                Some(value.z_to(Bit::Zero))
            }
            BehaviorKind::Ram { .. } if pin == "we" => Some(value.z_to(Bit::Zero)),
            // `Gate.valueChanged`'s `isX` is "every input bit is `Z`" for *every* binary
            // gate kind, and each `operate` treats a `Z` bit as `0` (`XorGate.operate`:
            // `acc != Z && bit != Z && acc != bit ? ONE : ZERO`). So And/Nand/Or/Nor and
            // Xor/Xnor share exactly this rule; `not`/`buffer` are single-input, and their
            // all-`Z` case is the only one (`Z → Z`), which the `None` arm already gives.
            BehaviorKind::Gate { op, .. }
                if pin.starts_with("in")
                    && matches!(
                        op,
                        GateOp::And
                            | GateOp::Nand
                            | GateOp::Or
                            | GateOp::Nor
                            | GateOp::Xor
                            | GateOp::Xnor
                    ) =>
            {
                if inputs.iter().all(|v| v.is_fully_z()) {
                    None // CE's `isX`: every input bit `Z` ⇒ the gate drives `Z`
                } else {
                    Some(value.z_to(Bit::Zero))
                }
            }
            // A priority decoder's line reads as **0**, not as a floating halt: CE's
            // `PriorityEncoder.valueChanged` scans for `== State.ONE` and skips everything
            // else, so a `Z` line is "not asserted", exactly like a 0. Substituting 0 lets
            // the eval's scan run; when *no* line is ONE it takes the `highest == -1`
            // branch and drives index=`Z`, valid=0, en_out=1 — CE's definite "no hit"
            // (which `all_z_outputs` would get wrong, driving valid/en_out `Z` too).
            // A genuine `X` (contention) is *not* substituted: `consume` only errors on
            // `Z`, so an `X` line never reaches this arm and still leaves the result
            // unknown. `en_in` is read without `consume` and treats `Z` as enabled
            // (the module-header rule), so only the `in{i}` lines are handled here.
            BehaviorKind::PriorityDecoder { .. } if pin.starts_with("in") => {
                Some(value.z_to(Bit::Zero))
            }
            _ => None,
        }
    }

    /// Timing parameters (see [`Timing`]) from the delay table in force
    /// (task B7).
    pub fn timing(&self, table: &crate::timing_table::TimingTable) -> Timing {
        use crate::components::GateOp as G;
        let (type_, bitsize) = match &self.kind {
            BehaviorKind::Not => ("gate.not", 1),
            BehaviorKind::Buffer => ("gate.buffer", 1),
            BehaviorKind::Gate { op, bitsize, .. } => (
                match op {
                    G::And => "gate.and",
                    G::Or => "gate.or",
                    G::Xor => "gate.xor",
                    G::Nand => "gate.nand",
                    G::Nor => "gate.nor",
                    G::Xnor => "gate.xnor",
                },
                *bitsize,
            ),
            BehaviorKind::Transistor { bitsize } => ("wiring.transistor", *bitsize),
            BehaviorKind::ControlledBuffer { bitsize } => ("wiring.controlled-buffer", *bitsize),
            BehaviorKind::Pin { .. } => ("wiring.pin", 1),
            BehaviorKind::Constant { .. } => ("wiring.constant", 1),
            BehaviorKind::Clock { .. } => ("wiring.clock", 1),
            BehaviorKind::Splitter { .. } => ("wiring.splitter", 1),
            BehaviorKind::Resistor { bitsize } => ("wiring.resistor", *bitsize),
            BehaviorKind::Probe => ("wiring.probe", 1),
            // A breakpoint observes; it adds no delay of its own (it is an
            // "ideal" kind in the delay table — docs/delay-table.md).
            BehaviorKind::Breakpoint { .. } => ("debug.breakpoint", 1),
            BehaviorKind::Mux { bitsize, .. } => ("plexers.mux", *bitsize),
            BehaviorKind::Demux { bitsize, .. } => ("plexers.demux", *bitsize),
            BehaviorKind::Decoder { .. } => ("plexers.decoder", 1),
            BehaviorKind::PriorityDecoder { .. } => ("plexers.priority-decoder", 1),
            BehaviorKind::Adder { bitsize } => ("arith.adder", *bitsize),
            BehaviorKind::Subtractor { bitsize } => ("arith.subtractor", *bitsize),
            BehaviorKind::Multiplier { bitsize } => ("arith.multiplier", *bitsize),
            BehaviorKind::Divider { bitsize } => ("arith.divider", *bitsize),
            BehaviorKind::Comparator { .. } => ("arith.comparator", 1),
            BehaviorKind::Negator => ("arith.negator", 1),
            BehaviorKind::Shifter { .. } => ("arith.shifter", 1),
            BehaviorKind::BitExtender { .. } => ("arith.bit-extender", 1),
            BehaviorKind::Register { .. } => ("mem.register", 1),
            BehaviorKind::Ram { bitsize, .. } => ("mem.ram", *bitsize),
            BehaviorKind::Rom { bitsize, .. } => ("mem.rom", *bitsize),
            BehaviorKind::Button { .. } => ("io.button", 1),
            BehaviorKind::Led => ("io.led", 1),
            BehaviorKind::HexDisplay => ("io.hexdisplay", 1),
            BehaviorKind::Text => ("misc.text", 1),
        };
        let mut t = table.timing(type_, bitsize);
        // Memories are read through an address decoder, so their access time grows
        // with the word count: a 16-word control table and a 64K-word store are not
        // the same part (docs/delay-table.md). Charge the instance's real depth.
        if matches!(
            &self.kind,
            BehaviorKind::Ram { .. } | BehaviorKind::Rom { .. }
        ) {
            if let Some(words) = self.memory_len() {
                t.access = table.mem_access(type_, words);
            }
        }
        t
    }
    // -- Engine/poke/autograder accessors ---------------------------------

    /// Drive an input pin (interactive poking / test setup, `Sim::poke`).
    pub fn set_pin_value(&mut self, v: Value) {
        if let BehaviorKind::Pin { is_output, value } = &mut self.kind {
            debug_assert!(!*is_output, "poke: output pins are read-only");
            *value = v;
        }
    }

    /// Press/release a button.
    pub fn set_pressed(&mut self, p: bool) {
        if let BehaviorKind::Button { pressed } = &mut self.kind {
            *pressed = p;
        }
    }

    /// Clear a RAM to 0 (CE's level-sensitive `PORT_CLEAR`, `RAM.java`): the
    /// engine calls this the moment the reset asserts, not at the next edge.
    /// Returns false for non-RAMs.
    pub fn clear_ram(&mut self) -> bool {
        if let BehaviorKind::Ram { bitsize, words, .. } = &mut self.kind {
            for w in words.iter_mut() {
                *w = Value::zero(*bitsize);
            }
            true
        } else {
            false
        }
    }

    /// Set a register's stored value (live poke, UI decision). Temporary: the
    /// next clock edge latches `d` as usual. Returns false for non-registers.
    pub fn set_register(&mut self, v: Value) -> bool {
        if let BehaviorKind::Register { state } = &mut self.kind {
            *state = v;
            true
        } else {
            false
        }
    }

    /// Set a clock component's current phase (the engines own the global
    /// clock; every clock component mirrors it, DESIGN.md §4.7).
    pub fn set_phase(&mut self, p: bool) {
        if let BehaviorKind::Clock { phase } = &mut self.kind {
            *phase = p;
        }
    }

    /// A register's current stored value (autograder read).
    pub fn register_value(&self) -> Option<&Value> {
        match &self.kind {
            BehaviorKind::Register { state } => Some(state),
            _ => None,
        }
    }

    /// Memory word count (RAM/ROM), for bounds-checked autograder access.
    pub fn memory_len(&self) -> Option<usize> {
        match &self.kind {
            BehaviorKind::Ram { words, .. } | BehaviorKind::Rom { words, .. } => Some(words.len()),
            _ => None,
        }
    }

    /// Read a memory word (autograder `mem_read`).
    pub fn memory_word(&self, addr: usize) -> Option<Value> {
        match &self.kind {
            BehaviorKind::Ram { words, .. } | BehaviorKind::Rom { words, .. } => {
                words.get(addr).cloned()
            }
            _ => None,
        }
    }

    /// Write a memory word (autograder `mem_write`; RAM only — ROMs are
    /// read-only at runtime but accept pre-run image loads via
    /// [`Behavior::load_words`]).
    pub fn set_memory_word(&mut self, addr: usize, v: Value) {
        if let BehaviorKind::Ram { words, .. } = &mut self.kind {
            if addr < words.len() {
                words[addr] = v;
            }
        }
    }

    /// Bulk-load a memory image (autoload / `--load`, tasks B9/B10).
    /// Extra words are ignored; missing words keep their previous value.
    /// Never panics (§11): a word wider than the memory's bitsize is a
    /// clean error naming the offending word (F1).
    pub fn load_words(&mut self, image: &[u64]) -> Result<(), String> {
        let words = match &mut self.kind {
            BehaviorKind::Ram { words, .. } | BehaviorKind::Rom { words, .. } => words,
            _ => return Ok(()),
        };
        for (i, w) in image.iter().enumerate() {
            if i >= words.len() {
                break;
            }
            let bitsize = words[i].width();
            if bitsize < 64 && (*w >> bitsize) != 0 {
                return Err(format!(
                    "image word {i} ({w:#x}) does not fit in {bitsize} bits"
                ));
            }
            words[i] = Value::from_u64(bitsize, *w);
        }
        Ok(())
    }

    /// The `autoload` path of a memory (resolved/sandboxed by the loader,
    /// task B9, per DESIGN.md §11).
    pub fn autoload(&self) -> Option<&str> {
        match &self.kind {
            BehaviorKind::Ram { autoload, .. } | BehaviorKind::Rom { autoload, .. } => {
                autoload.as_deref()
            }
            _ => None,
        }
    }

    /// Which eval inputs combinationally affect the outputs (the zero-delay
    /// engine's levelization, task B5). Indices are positions in the eval
    /// `ins` slice (input pins in pin-signature order). Default: all inputs.
    pub fn comb_input_deps(&self, n_inputs: usize) -> Vec<usize> {
        match &self.kind {
            // q comes from internal state only.
            BehaviorKind::Register { .. } => Vec::new(),
            // dout = f(state, addr) — din/we/clk only matter at the edge.
            BehaviorKind::Ram { .. } => vec![0],
            _ => (0..n_inputs).collect(),
        }
    }

    /// Approximate heap bytes a clone of this behavior's state will copy. Used
    /// only to keep the interactive step-back ring from cloning a huge memory
    /// image dozens of times; exact accounting is unnecessary.
    pub fn state_bytes(&self) -> usize {
        match &self.kind {
            BehaviorKind::Ram { words, .. } | BehaviorKind::Rom { words, .. } => {
                words.len() * std::mem::size_of::<Value>()
            }
            _ => 0,
        }
    }

    /// Snapshot of internal state (task B5 savestates). JSON-encoded via
    /// the IPC `WireValue` hex masks — deterministic by construction.
    pub fn save_state(&self) -> Json {
        match &self.kind {
            BehaviorKind::Register { state } => value_to_json(state),
            BehaviorKind::Ram { words, .. } | BehaviorKind::Rom { words, .. } => {
                Json::Array(words.iter().map(value_to_json).collect())
            }
            BehaviorKind::Pin {
                is_output: false,
                value,
            } => value_to_json(value),
            BehaviorKind::Button { pressed } => Json::Bool(*pressed),
            BehaviorKind::Clock { phase } => Json::Bool(*phase),
            _ => Json::Null,
        }
    }

    /// Restore a snapshot produced by [`Behavior::save_state`]. Returns
    /// `false` on shape/width mismatch (snapshot from a different circuit).
    pub fn load_state(&mut self, state: &Json) -> bool {
        match &mut self.kind {
            BehaviorKind::Register { state: s } => {
                let Some(v) = value_from_json(state, s.width()) else {
                    return false;
                };
                *s = v;
                true
            }
            BehaviorKind::Ram { words, .. } | BehaviorKind::Rom { words, .. } => {
                let Json::Array(items) = state else {
                    return false;
                };
                if items.len() != words.len() {
                    return false;
                }
                for (w, item) in words.iter_mut().zip(items) {
                    let Some(v) = value_from_json(item, w.width()) else {
                        return false;
                    };
                    *w = v;
                }
                true
            }
            BehaviorKind::Pin {
                is_output: false,
                value,
            } => {
                let Some(v) = value_from_json(state, value.width()) else {
                    return false;
                };
                *value = v;
                true
            }
            BehaviorKind::Button { pressed } => {
                let Some(b) = state.as_bool() else {
                    return false;
                };
                *pressed = b;
                true
            }
            BehaviorKind::Clock { phase } => {
                let Some(b) = state.as_bool() else {
                    return false;
                };
                *phase = b;
                true
            }
            // Stateless kinds accept (and ignore) the null placeholder.
            _ => state.is_null(),
        }
    }
}

fn value_to_json(v: &Value) -> Json {
    serde_json::to_value(v.to_wire_value()).expect("WireValue serializes")
}

fn value_from_json(j: &Json, width: u32) -> Option<Value> {
    let wv: crate::api::WireValue = serde_json::from_value(j.clone()).ok()?;
    Value::from_wire_value(&wv, width).ok()
}

/// One bit of the splitter's per-bit resolution: two candidate drives
/// (`Z` = no drive); agreement → that value, disagreement → `X`.
fn merge_bit(a: Bit, b: Bit) -> Bit {
    match (a, b) {
        (Bit::Z, x) | (x, Bit::Z) => x,
        (Bit::X, _) | (_, Bit::X) => Bit::X,
        (x, y) if x == y => x,
        _ => Bit::X,
    }
}

fn zero() -> Value {
    Value::zero(1)
}
fn one() -> Value {
    Value::from_u64(1, 1)
}

/// Convenience for engines: build a behavior straight from the raw
/// `(type, attrs)` pair (wrapping `components::config` + `Behavior::new`).
pub fn from_type_attrs(type_: &str, attrs: &Map<String, Json>) -> Option<Behavior> {
    let cfg = crate::components::config(type_, attrs)?;
    Behavior::new(&cfg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mk(type_: &str, attrs: Json) -> Behavior {
        let attrs = attrs.as_object().unwrap().clone();
        let cfg = crate::components::config(type_, &attrs).unwrap();
        Behavior::new(&cfg).unwrap()
    }

    fn k(width: u32, v: u64) -> Value {
        Value::from_u64(width, v)
    }

    fn refs(vs: &[Value]) -> Vec<&Value> {
        vs.iter().collect()
    }

    const KNOWN: [Bit; 3] = [Bit::Zero, Bit::One, Bit::X];

    // ---- Gates -------------------------------------------------------

    #[test]
    fn gate_truth_tables_incl_x() {
        let ops = [
            ("gate.and", GateOp::And),
            ("gate.or", GateOp::Or),
            ("gate.xor", GateOp::Xor),
            ("gate.nand", GateOp::Nand),
            ("gate.nor", GateOp::Nor),
            ("gate.xnor", GateOp::Xnor),
        ];
        for (type_, op) in ops {
            let g = mk(type_, json!({}));
            for a in KNOWN {
                for b in KNOWN {
                    let ins = [Value::from_bits(&[a]), Value::from_bits(&[b])];
                    let out = g.eval(&refs(&ins)).unwrap();
                    // Reference truth tables (three-valued logic).
                    let base = match op.base().0 {
                        GateOp::And => match (a, b) {
                            (Bit::Zero, _) | (_, Bit::Zero) => Bit::Zero,
                            (Bit::One, Bit::One) => Bit::One,
                            _ => Bit::X,
                        },
                        GateOp::Or => match (a, b) {
                            (Bit::One, _) | (_, Bit::One) => Bit::One,
                            (Bit::Zero, Bit::Zero) => Bit::Zero,
                            _ => Bit::X,
                        },
                        _ => match (a, b) {
                            (Bit::X, _) | (_, Bit::X) => Bit::X,
                            (x, y) if x == y => Bit::Zero,
                            _ => Bit::One,
                        },
                    };
                    let expect = if op.base().1 { not_bit(base) } else { base };
                    assert_eq!(out[0], Value::from_bits(&[expect]), "{type_}({a}, {b})");
                }
            }
        }
    }

    fn not_bit(b: Bit) -> Bit {
        match b {
            Bit::Zero => Bit::One,
            Bit::One => Bit::Zero,
            x => x,
        }
    }

    #[test]
    fn gate_multi_input_and_wide() {
        let g = mk("gate.and", json!({"inputs": 4, "bitsize": 8}));
        let ins = [k(8, 0xFF), k(8, 0xF0), k(8, 0xCC), k(8, 0xAA)];
        assert_eq!(g.eval(&refs(&ins)).unwrap(), vec![k(8, 0x80)]);
        // One low input dominates.
        let ins = [k(8, 0xFF), k(8, 0x00), k(8, 0xFF), k(8, 0xFF)];
        assert_eq!(g.eval(&refs(&ins)).unwrap(), vec![k(8, 0x00)]);
    }

    #[test]
    fn gate_truth_tables() {
        // NAND/NOR/XNOR are their own types (negateInputs was removed,
        // UI_OVERHAUL §24): each must equal the composition of the primitives.
        let and = mk("gate.and", json!({}));
        let or = mk("gate.or", json!({}));
        let xor = mk("gate.xor", json!({}));
        let not = mk("gate.not", json!({}));
        let nand = mk("gate.nand", json!({}));
        let nor = mk("gate.nor", json!({}));
        let xnor = mk("gate.xnor", json!({}));
        for a in KNOWN {
            for b in KNOWN {
                let ins = [Value::from_bits(&[a]), Value::from_bits(&[b])];
                let and_out = and.eval(&refs(&ins)).unwrap();
                let or_out = or.eval(&refs(&ins)).unwrap();
                let xor_out = xor.eval(&refs(&ins)).unwrap();
                assert_eq!(
                    nand.eval(&refs(&ins)).unwrap(),
                    not.eval(&refs(&and_out)).unwrap(),
                    "NAND at {a},{b}"
                );
                assert_eq!(
                    nor.eval(&refs(&ins)).unwrap(),
                    not.eval(&refs(&or_out)).unwrap(),
                    "NOR at {a},{b}"
                );
                assert_eq!(
                    xnor.eval(&refs(&ins)).unwrap(),
                    not.eval(&refs(&xor_out)).unwrap(),
                    "XNOR at {a},{b}"
                );
            }
        }
    }

    #[test]
    fn gate_input_bubbles() {
        // `negate` inverts the listed inputs *before* the function, so the CE schematics'
        // bubbled gates mean what they draw. Every pipelined course design uses these in
        // its hazard/forwarding logic, so getting them wrong stalls the pipeline.
        let and_b0 = mk("gate.and", json!({"inputs": 2, "negate": [0]}));
        let ins = [k(1, 0), k(1, 1)];
        assert_eq!(
            and_b0.eval(&refs(&ins)).unwrap(),
            vec![k(1, 1)],
            "AND(!0, 1) = 1"
        );
        let ins = [k(1, 1), k(1, 1)];
        assert_eq!(
            and_b0.eval(&refs(&ins)).unwrap(),
            vec![k(1, 0)],
            "AND(!1, 1) = 0"
        );

        let or_b1 = mk("gate.or", json!({"inputs": 2, "negate": [1]}));
        let ins = [k(1, 0), k(1, 1)];
        assert_eq!(
            or_b1.eval(&refs(&ins)).unwrap(),
            vec![k(1, 0)],
            "OR(0, !1) = 0"
        );

        // All inputs bubbled: the gate becomes its dual (De Morgan), not a no-op.
        let and_both = mk("gate.and", json!({"inputs": 2, "negate": [0, 1]}));
        let ins = [k(1, 0), k(1, 0)];
        assert_eq!(
            and_both.eval(&refs(&ins)).unwrap(),
            vec![k(1, 1)],
            "AND(!0, !0) = 1"
        );

        // Output inversion and input bubbles compose: a bubbled NOR = OR(!a, !b) negated.
        let nor_b0 = mk("gate.nor", json!({"inputs": 2, "negate": [0]}));
        let ins = [k(1, 0), k(1, 0)];
        assert_eq!(
            nor_b0.eval(&refs(&ins)).unwrap(),
            vec![k(1, 0)],
            "NOR(!0, 0) = 0"
        );

        // A bubble propagates X like any input; a bubbled input still consumes (Z halts).
        let ins = [Value::x(1), k(1, 1)];
        assert_eq!(and_b0.eval(&refs(&ins)).unwrap(), vec![Value::x(1)]);
        let ins = [Value::z(1), k(1, 1)];
        assert_eq!(and_b0.eval(&refs(&ins)), Err(FloatingRead::at("in0")));
    }

    #[test]
    fn not_and_buffer() {
        let n = mk("gate.not", json!({"bitsize": 4}));
        let ins = [k(4, 0b1010)];
        assert_eq!(n.eval(&refs(&ins)).unwrap(), vec![k(4, 0b0101)]);
        let b = mk("gate.buffer", json!({"bitsize": 4}));
        assert_eq!(b.eval(&refs(&ins)).unwrap(), vec![k(4, 0b1010)]);
        // X passes through; Z halts naming the pin.
        let ins = [Value::x(4)];
        assert_eq!(n.eval(&refs(&ins)).unwrap(), vec![Value::x(4)]);
        let ins = [Value::z(4)];
        assert_eq!(n.eval(&refs(&ins)), Err(FloatingRead::at("in")));
    }

    // ---- Controlled buffer & tri-state contention --------------------

    #[test]
    fn controlled_buffer_states() {
        let cb = mk("wiring.controlled-buffer", json!({"bitsize": 8}));
        // Enabled: passthrough.
        let ins = [k(8, 0x5A), k(1, 1)];
        assert_eq!(cb.eval(&refs(&ins)).unwrap(), vec![k(8, 0x5A)]);
        // Disabled: output floats.
        let ins = [k(8, 0x5A), k(1, 0)];
        assert_eq!(cb.eval(&refs(&ins)).unwrap(), vec![Value::z(8)]);
        // en = X → output X.
        let ins = [k(8, 0x5A), Value::x(1)];
        assert_eq!(cb.eval(&refs(&ins)).unwrap(), vec![Value::x(8)]);
        // Z on data: consumed only while enabled (incl. en=X).
        for en in [k(1, 1), Value::x(1)] {
            let ins = [Value::z(8), en];
            assert_eq!(cb.eval(&refs(&ins)), Err(FloatingRead::at("in")));
        }
        let ins = [Value::z(8), k(1, 0)];
        assert!(cb.eval(&refs(&ins)).is_ok());
        // Z on the enable is **not** an error and **not** an unknown: CE's
        // `ControlledBuffer` tests `== State.ONE`, so an enable holding no value is
        // *disabled* — the part drives nothing and its net belongs to its other writers.
        let ins = [k(8, 0), Value::z(1)];
        assert_eq!(cb.eval(&refs(&ins)).unwrap(), vec![Value::z(8)]);
    }

    #[test]
    fn tristate_bus_contention_is_x() {
        let a = mk("wiring.controlled-buffer", json!({"bitsize": 8}));
        let b = mk("wiring.controlled-buffer", json!({"bitsize": 8}));
        // Both enabled, disagreeing → contention merge on the net → X.
        let out_a = a.eval(&refs(&[k(8, 0xFF), k(1, 1)])).unwrap();
        let out_b = b.eval(&refs(&[k(8, 0x00), k(1, 1)])).unwrap();
        assert_eq!(
            Value::contention_merge(8, &[out_a[0], out_b[0]]),
            Value::x(8)
        );
        // Both enabled, agreeing → no contention.
        let out_a = a.eval(&refs(&[k(8, 0xFF), k(1, 1)])).unwrap();
        let out_b = b.eval(&refs(&[k(8, 0xFF), k(1, 1)])).unwrap();
        assert_eq!(
            Value::contention_merge(8, &[out_a[0], out_b[0]]),
            k(8, 0xFF)
        );
        // One disabled (drives Z): the other wins.
        let out_a = a.eval(&refs(&[k(8, 0xFF), k(1, 0)])).unwrap();
        let out_b = b.eval(&refs(&[k(8, 0x2A), k(1, 1)])).unwrap();
        assert_eq!(
            Value::contention_merge(8, &[out_a[0], out_b[0]]),
            k(8, 0x2A)
        );
        // Both disabled: the bus idles at Z (legal — §4.1).
        let out_a = a.eval(&refs(&[k(8, 0xFF), k(1, 0)])).unwrap();
        let out_b = b.eval(&refs(&[k(8, 0x2A), k(1, 0)])).unwrap();
        assert_eq!(
            Value::contention_merge(8, &[out_a[0], out_b[0]]),
            Value::z(8)
        );
    }

    // ---- Plexers -------------------------------------------------------

    #[test]
    fn mux_selects_and_ignores_unselected() {
        let m = mk("plexers.mux", json!({"bitsize": 8, "selectBits": 2}));
        let data = [k(8, 10), k(8, 20), k(8, 30), k(8, 40)];
        for i in 0..4u64 {
            let mut ins: Vec<Value> = data.to_vec();
            ins.push(k(2, i));
            assert_eq!(m.eval(&refs(&ins)).unwrap(), vec![k(8, 10 * (i + 1))]);
        }
        // Unselected inputs float: fine (not consumed).
        let ins = [Value::z(8), Value::z(8), k(8, 30), Value::z(8), k(2, 2)];
        assert_eq!(m.eval(&refs(&ins)).unwrap(), vec![k(8, 30)]);
        // Selected input floats: halt naming it.
        let ins = [k(8, 10), Value::z(8), k(8, 30), k(8, 40), k(2, 1)];
        assert_eq!(m.eval(&refs(&ins)), Err(FloatingRead::at("in1")));
        // Floating select: halt.
        let ins = [k(8, 10), k(8, 20), k(8, 30), k(8, 40), Value::z(2)];
        assert_eq!(m.eval(&refs(&ins)), Err(FloatingRead::at("sel")));
    }

    #[test]
    fn mux_x_select() {
        let m = mk("plexers.mux", json!({"bitsize": 8, "selectBits": 1}));
        // All data equal → that value even with X select.
        let ins = [k(8, 7), k(8, 7), Value::x(1)];
        assert_eq!(m.eval(&refs(&ins)).unwrap(), vec![k(8, 7)]);
        // Differing data → X.
        let ins = [k(8, 7), k(8, 9), Value::x(1)];
        assert_eq!(m.eval(&refs(&ins)).unwrap(), vec![Value::x(8)]);
        // X select consumes all data (conservative rule).
        let ins = [Value::z(8), k(8, 9), Value::x(1)];
        assert_eq!(m.eval(&refs(&ins)), Err(FloatingRead::at("in0")));
    }

    #[test]
    fn demux_and_decoder() {
        let d = mk("plexers.demux", json!({"bitsize": 4, "selectBits": 2}));
        let ins = [k(4, 0xB), k(2, 2)];
        assert_eq!(
            d.eval(&refs(&ins)).unwrap(),
            vec![k(4, 0), k(4, 0), k(4, 0xB), k(4, 0)]
        );
        let ins = [k(4, 0xB), Value::x(2)];
        assert_eq!(d.eval(&refs(&ins)).unwrap(), vec![Value::x(4); 4]);
        let ins = [Value::z(4), k(2, 0)];
        assert_eq!(d.eval(&refs(&ins)), Err(FloatingRead::at("in")));

        let dec = mk("plexers.decoder", json!({"inputBits": 3}));
        let ins = [k(3, 5)];
        let outs = dec.eval(&refs(&ins)).unwrap();
        assert_eq!(outs.len(), 8);
        assert_eq!(outs[5], k(1, 1));
        assert!(outs
            .iter()
            .enumerate()
            .all(|(i, o)| *o == k(1, (i == 5) as u64)));
        let ins = [Value::x(3)];
        assert_eq!(dec.eval(&refs(&ins)).unwrap(), vec![Value::x(1); 8]);
    }

    #[test]
    fn priority_decoder() {
        // 4 lines → 2-bit index; in3 has the highest priority.  The trailing `k(1, 1)`
        // is `en_in` (enabled); outputs are `out`, `valid`, `en_out`.
        let p = mk("plexers.priority-decoder", json!({"inputBits": 4}));
        let only1 = [k(1, 0), k(1, 1), k(1, 0), k(1, 0), k(1, 1)];
        assert_eq!(
            p.eval(&refs(&only1)).unwrap(),
            vec![k(2, 1), k(1, 1), k(1, 0)]
        );
        // in1 and in3 asserted → in3 wins.
        let hi = [k(1, 0), k(1, 1), k(1, 0), k(1, 1), k(1, 1)];
        assert_eq!(p.eval(&refs(&hi)).unwrap(), vec![k(2, 3), k(1, 1), k(1, 0)]);
        // Nothing asserted → no index — **`Z`**, as CE pushes it (`PriorityEncoder.valueChanged`,
        // the `highest == -1` branch: `new WireValue(bitSize, State.Z)`), so the net belongs to
        // whatever else is on it rather than being driven unknown — `valid` low, and `en_out`
        // high: "nothing here, ask the next stage".
        let none = [k(1, 0), k(1, 0), k(1, 0), k(1, 0), k(1, 1)];
        assert_eq!(
            p.eval(&refs(&none)).unwrap(),
            vec![Value::z(2), k(1, 0), k(1, 1)]
        );
        // An X above every known 1 leaves the result unknown.
        let x_hi = [k(1, 1), k(1, 0), k(1, 0), Value::x(1), k(1, 1)];
        assert_eq!(
            p.eval(&refs(&x_hi)).unwrap(),
            vec![Value::x(2), Value::x(1), Value::x(1)]
        );
        // An X below a higher 1 is masked.
        let x_lo = [Value::x(1), k(1, 1), k(1, 0), k(1, 0), k(1, 1)];
        assert_eq!(
            p.eval(&refs(&x_lo)).unwrap(),
            vec![k(2, 1), k(1, 1), k(1, 0)]
        );
        // Floating line → halt (the lines consume while enabled).
        let z = [Value::z(1), k(1, 0), k(1, 0), k(1, 0), k(1, 1)];
        assert_eq!(p.eval(&refs(&z)), Err(FloatingRead::at("in0")));
        // 8 lines → 3-bit index; in7 wins over in0.
        let p8 = mk("plexers.priority-decoder", json!({"inputBits": 8}));
        let mut ins8: Vec<Value> = (0..8).map(|i| k(1, u64::from(i == 0 || i == 7))).collect();
        ins8.push(k(1, 1));
        assert_eq!(
            p8.eval(&refs(&ins8)).unwrap(),
            vec![k(3, 7), k(1, 1), k(1, 0)]
        );
    }

    /// The enable chain of DESIGN.md §6 / UI_OVERHAUL §88: `en_out` is the cascade carry
    /// (`1` = "nothing found here"), a driven `0` disables the stage, and an *unconnected*
    /// enable (`Z`) is treated as enabled — the one deliberate divergence from CircuitSim
    /// CE, whose enable field simply starts low.
    #[test]
    fn priority_decoder_enable_chain() {
        let p = mk("plexers.priority-decoder", json!({"inputBits": 4}));
        let hit = [k(1, 0), k(1, 0), k(1, 1), k(1, 0)];
        let silent = [k(1, 0), k(1, 0), k(1, 0), k(1, 0)];

        // A driven 0 disables: no index, no group signal, and nothing passed on. CE's
        // `!isEnabled` branch pushes `State.Z` for the index too — no drive, not an unknown.
        let mut disabled = hit.to_vec();
        disabled.push(k(1, 0));
        assert_eq!(
            p.eval(&refs(&disabled)).unwrap(),
            vec![Value::z(2), k(1, 0), k(1, 0)]
        );

        // Disabled, the lines are not consumed, so a floating line is not an error.
        let mut disabled_z = silent.to_vec();
        disabled_z.push(k(1, 0));
        disabled_z[0] = Value::z(1);
        assert!(p.eval(&refs(&disabled_z)).is_ok());

        // Unconnected enable reads Z → enabled, so a standalone encoder still answers.
        let mut unconnected = hit.to_vec();
        unconnected.push(Value::z(1));
        assert_eq!(
            p.eval(&refs(&unconnected)).unwrap(),
            vec![k(2, 2), k(1, 1), k(1, 0)]
        );

        // An X enable is conservative: the stage might or might not be listening.
        let mut unknown = hit.to_vec();
        unknown.push(Value::x(1));
        assert_eq!(
            p.eval(&refs(&unknown)).unwrap(),
            vec![Value::x(2), Value::x(1), Value::x(1)]
        );

        // Cascade: stage one is silent (`en_out` = 1), stage two sees the hit.
        let mut first = silent.to_vec();
        first.push(k(1, 1));
        let first_out = p.eval(&refs(&first)).unwrap();
        assert_eq!(first_out[2], k(1, 1));
        let mut second = hit.to_vec();
        second.push(first_out[2]); // en_in ← stage one's en_out
        assert_eq!(
            p.eval(&refs(&second)).unwrap(),
            vec![k(2, 2), k(1, 1), k(1, 0)]
        );
    }

    // ---- Arithmetic ----------------------------------------------------

    #[test]
    fn adder_subtractor() {
        let add = mk("arith.adder", json!({"bitsize": 32}));
        let ins = [k(32, 0xFFFF_FFFF), k(32, 1), k(1, 0)];
        assert_eq!(
            add.eval(&refs(&ins)).unwrap(),
            vec![k(32, 0), k(1, 1)] // wraps, carries out
        );
        let ins = [k(32, 0xFFFF_FFFF), k(32, 0xFFFF_FFFF), k(1, 1)];
        assert_eq!(
            add.eval(&refs(&ins)).unwrap(),
            vec![k(32, 0xFFFF_FFFF), k(1, 1)]
        );
        // Full-width (32-bit) adder with carry in/out chain.
        let ins = [k(32, 1), k(32, 0xFFFF_FFFF), k(1, 1)];
        assert_eq!(add.eval(&refs(&ins)).unwrap(), vec![k(32, 1), k(1, 1)]);
        // (Multi-limb arithmetic is exercised by the Value tests and by
        // the 32×32→64 multiplier; no component attr exceeds 32 bits.)
        // X propagation, Z consumption.
        let ins = [Value::x(32), k(32, 1), k(1, 0)];
        assert_eq!(
            add.eval(&refs(&ins)).unwrap(),
            vec![Value::x(32), Value::x(1)]
        );
        let ins = [k(32, 1), k(32, 1), Value::z(1)];
        assert_eq!(add.eval(&refs(&ins)), Err(FloatingRead::at("cin")));

        let sub = mk("arith.subtractor", json!({"bitsize": 8}));
        let ins = [k(8, 10), k(8, 3), k(1, 0)];
        assert_eq!(sub.eval(&refs(&ins)).unwrap(), vec![k(8, 7), k(1, 0)]);
        let ins = [k(8, 3), k(8, 10), k(1, 0)];
        assert_eq!(sub.eval(&refs(&ins)).unwrap(), vec![k(8, 249), k(1, 1)]);
        let ins = [k(8, 10), k(8, 10), k(1, 1)];
        assert_eq!(sub.eval(&refs(&ins)).unwrap(), vec![k(8, 0xFF), k(1, 1)]);
    }

    #[test]
    fn multiplier_divider() {
        let mul = mk("arith.multiplier", json!({"bitsize": 32}));
        let ins = [k(32, 0xFFFF), k(32, 0xFFFF)];
        assert_eq!(mul.eval(&refs(&ins)).unwrap(), vec![k(64, 0xFFFE_0001)]);

        let div = mk("arith.divider", json!({"bitsize": 8}));
        let ins = [k(8, 100), k(8, 7)];
        assert_eq!(div.eval(&refs(&ins)).unwrap(), vec![k(8, 14), k(8, 2)]);
        // Divide by zero → X, X (documented).
        let ins = [k(8, 100), k(8, 0)];
        assert_eq!(
            div.eval(&refs(&ins)).unwrap(),
            vec![Value::x(8), Value::x(8)]
        );
    }

    #[test]
    fn comparator_negator() {
        let cmp = mk("arith.comparator", json!({"bitsize": 16}));
        assert_eq!(
            cmp.eval(&refs(&[k(16, 5), k(16, 9)])).unwrap(),
            vec![k(1, 1), k(1, 0), k(1, 0)]
        );
        assert_eq!(
            cmp.eval(&refs(&[k(16, 9), k(16, 9)])).unwrap(),
            vec![k(1, 0), k(1, 1), k(1, 0)]
        );
        assert_eq!(
            cmp.eval(&refs(&[k(16, 9), k(16, 5)])).unwrap(),
            vec![k(1, 0), k(1, 0), k(1, 1)]
        );
        assert_eq!(
            cmp.eval(&refs(&[Value::x(16), k(16, 5)])).unwrap(),
            vec![Value::x(1), Value::x(1), Value::x(1)]
        );

        let neg = mk("arith.negator", json!({"bitsize": 8}));
        assert_eq!(neg.eval(&refs(&[k(8, 1)])).unwrap(), vec![k(8, 0xFF)]);
        assert_eq!(neg.eval(&refs(&[k(8, 0xFF)])).unwrap(), vec![k(8, 1)]);
    }

    #[test]
    fn shifter_modes() {
        let v = k(8, 0b1000_0001);
        let cases = [
            ("ll", 0b0000_0010),
            ("lr", 0b0100_0000),
            ("ar", 0b1100_0000),
            ("rl", 0b0000_0011),
            ("rr", 0b1100_0000),
        ];
        for (mode, expect) in cases {
            let sh = mk("arith.shifter", json!({"bitsize": 8, "shift": mode}));
            assert_eq!(
                sh.eval(&refs(&[v, k(2, 1)])).unwrap(),
                vec![k(8, expect)],
                "shift {mode}"
            );
        }
        let sh = mk("arith.shifter", json!({"bitsize": 8}));
        assert_eq!(
            sh.eval(&refs(&[v, Value::x(3)])).unwrap(),
            vec![Value::x(8)]
        );
        assert_eq!(
            sh.eval(&refs(&[v, Value::z(3)])),
            Err(FloatingRead::at("amt"))
        );
    }

    #[test]
    fn bit_extender() {
        let zx = mk("arith.bit-extender", json!({"inBits": 8, "outBits": 16}));
        assert_eq!(zx.eval(&refs(&[k(8, 0x81)])).unwrap(), vec![k(16, 0x0081)]);
        let sx = mk(
            "arith.bit-extender",
            json!({"inBits": 8, "outBits": 16, "mode": "sign"}),
        );
        assert_eq!(sx.eval(&refs(&[k(8, 0x81)])).unwrap(), vec![k(16, 0xFF81)]);
        assert_eq!(sx.eval(&refs(&[k(8, 0x71)])).unwrap(), vec![k(16, 0x0071)]);
        // X sign bit → X extension.
        let sx2 = mk(
            "arith.bit-extender",
            json!({"inBits": 1, "outBits": 4, "mode": "sign"}),
        );
        assert_eq!(sx2.eval(&refs(&[Value::x(1)])).unwrap(), vec![Value::x(4)]);

        // `one`: fill the new upper bits with 1, **ignoring the input** — CE's
        // `BitExtender.valueChanged` `case ONE` (`for (i = inBits; i < outBits; i++)
        // extended.setBit(i, ONE)`), which falls through from `case SIGN` only when the
        // sign bit is 1. A design that wants a sign extender out of it decides for itself
        // (comparing and muxing against a `zero` path), so reading it as `zero` inverts
        // every negative immediate — a real submission's `$sp` came out `0x109FFF` instead
        // of `0x9FFF` that way (docs/bugs.md, Round 24).
        let ox = mk(
            "arith.bit-extender",
            json!({"inBits": 8, "outBits": 16, "mode": "one"}),
        );
        assert_eq!(ox.eval(&refs(&[k(8, 0x81)])).unwrap(), vec![k(16, 0xFF81)]);
        assert_eq!(
            ox.eval(&refs(&[k(8, 0x71)])).unwrap(),
            vec![k(16, 0xFF71)],
            "unlike `sign`, `one` does not look at the input"
        );
        assert_eq!(ox.eval(&refs(&[k(8, 0x00)])).unwrap(), vec![k(16, 0xFF00)]);
        // The low `inBits` are still the input's own bits.
        assert_eq!(ox.eval(&refs(&[k(8, 0xAB)])).unwrap(), vec![k(16, 0xFFAB)]);
    }

    // ---- Splitter ------------------------------------------------------

    #[test]
    fn splitter_taps_its_bus_and_assembles_only_where_bits_are_driven() {
        // splits sorted by name: pin order is [bus, hi, lo].
        let sp = mk(
            "wiring.splitter",
            json!({"busBits": 8, "splits": {"lo": [0, 1, 2, 3], "hi": [4, 5, 6, 7]}}),
        );
        // Bus driven by others → the splits read it. The splitter does NOT drive the
        // bus back: it merely taps it, and echoing the bus would make it a second
        // writer on a net that already has one (the old engine's echo is what put X
        // on a converted CPU's instruction bus).
        let nets = [k(8, 0xAB), Value::z(4), Value::z(4)];
        let out = sp.eval_splitter(&nets);
        assert_eq!(out[0], Value::z(8), "the bus keeps its own writer");
        assert_eq!(out[1], k(4, 0xA)); // hi
        assert_eq!(out[2], k(4, 0xB)); // lo
                                       // Splits driven → the bus is assembled from them (the other idiom). The split pins
                                       // are *also* driven here, with the value the splitter received on the bus (nothing,
                                       // in this case) — CE pushes every slice on a change and lets the net merge judge.
        let nets = [Value::z(8), k(4, 0xA), k(4, 0xB)];
        let out = sp.eval_splitter(&nets);
        assert_eq!(out[0], k(8, 0xAB));
        assert_eq!(out[1], Value::z(4));
        assert_eq!(out[2], Value::z(4));
        // Everything floating → drives Z (no-op in the net merge); no error.
        let nets = [Value::z(8), Value::z(4), Value::z(4)];
        let out = sp.eval_splitter(&nets);
        assert_eq!(out[0], Value::z(8));
        assert_eq!(out[1], Value::z(4));
    }

    #[test]
    fn a_split_driving_a_bus_bit_is_a_short_the_net_merge_reports() {
        let sp = mk(
            "wiring.splitter",
            json!({"busBits": 8, "splits": {"lo": [0, 1, 2, 3], "hi": [4, 5, 6, 7]}}),
        );
        // Bus driven 0x00 by others while lo is driven 0xF. The splitter states its
        // authority over the bits it assembles; the *net merge* is what turns the
        // disagreement into X and the engine's `net_contended` into a short report —
        // the splitter itself is not the place to decide that.
        let nets = [k(8, 0x00), Value::z(4), k(4, 0xF)];
        let out = sp.eval_splitter(&nets);
        assert_eq!(
            out[0],
            Value::from_bits(&[
                Bit::One,
                Bit::One,
                Bit::One,
                Bit::One,
                Bit::Z,
                Bit::Z,
                Bit::Z,
                Bit::Z,
            ]),
            "its bits, from the split that drives them — Z elsewhere (not driving)"
        );
        // The split drive is what *other parts* drive on the bus at lo's bit positions —
        // 0x00 here — so it disagrees with lo's own writer, and the merge reports it. CE does
        // the same: it slices the bus value it *received*, and the net merge decides.
        assert_eq!(out[2], k(4, 0x0), "lo is driven with the bus's bits");
        assert_eq!(out[1], k(4, 0x0), "hi reads the bus's high nibble");
        let (merged, contended) = Value::contention_merge_detail(8, &[k(8, 0x00), out[0]]);
        assert!(merged.has_x(), "0x00 vs 0x0f is a short: {merged:?}");
        assert!(contended);
    }

    #[test]
    fn splitter_bit_reversal_map() {
        // Array position = split-pin bit; value = bus bit index.
        let sp = mk(
            "wiring.splitter",
            json!({"busBits": 4, "splits": {"rev": [3, 2, 1, 0]}}),
        );
        let nets = [k(4, 0b1000), Value::z(4)];
        let out = sp.eval_splitter(&nets);
        assert_eq!(out[0], Value::z(4)); // tapping, not driving
        assert_eq!(out[1], k(4, 0b0001)); // rev bit0 ↔ bus bit3
    }

    // ---- Register ------------------------------------------------------

    fn reg() -> Behavior {
        mk("mem.register", json!({"bitsize": 8}))
    }

    fn reg_ins(d: Value, en: Value) -> [Value; 4] {
        // clk=1 (the engine calls rising_edge on the edge); rst a **driven 0**. A reset is
        // something a design states: since v6 the engine does not read a floating one as
        // deasserted (the transpiler writes CE's value in; the loader materialises one for
        // a file written under the old rule), so a test that wants a deasserted reset says so.
        [d, k(1, 1), en, k(1, 0)]
    }

    fn reg_ins_rst(d: Value, en: Value, rst: Value) -> [Value; 4] {
        [d, k(1, 1), en, rst]
    }

    /// RAM edge inputs (addr, din, we, clk, rst) with the same driven deasserted reset.
    fn ram_ins(addr: Value, din: Value, we: Value) -> [Value; 5] {
        [addr, din, we, k(1, 1), k(1, 0)]
    }

    #[test]
    fn resistor_pulls_only_a_floating_side_and_passes_both_drives() {
        let r = mk("wiring.resistor", json!({"bitsize": 1}));
        // b is driven high, a floats: the resistor drives high onto a, and Z
        // (no decision) onto b so it does not become a second writer there.
        assert_eq!(
            r.eval_resistor(&[Value::z(1), k(1, 1)]),
            vec![k(1, 1), Value::z(1)]
        );
        // Symmetric: a low side pulls b low.
        assert_eq!(
            r.eval_resistor(&[k(1, 0), Value::z(1)]),
            vec![Value::z(1), k(1, 0)]
        );
        // Both sides float → neither side is driven.
        assert_eq!(
            r.eval_resistor(&[Value::z(1), Value::z(1)]),
            vec![Value::z(1), Value::z(1)]
        );
        // Both sides already driven → the resistor does not fight either one.
        assert_eq!(
            r.eval_resistor(&[k(1, 0), k(1, 1)]),
            vec![Value::z(1), Value::z(1)]
        );
    }

    #[test]
    fn transistor_conducts_only_on_a_driven_enable_and_floats_otherwise() {
        let t = mk("wiring.transistor", json!({"bitsize": 8}));
        // gate high → conducts; gate low → floats.
        assert_eq!(
            t.eval(&refs(&[k(8, 0x5a), k(1, 1)])).unwrap(),
            vec![k(8, 0x5a)]
        );
        assert_eq!(
            t.eval(&refs(&[k(8, 0x5a), k(1, 0)])).unwrap(),
            vec![Value::z(8)]
        );
        // gate X → unknown, and the data is consumed (it might be passing).
        assert_eq!(
            t.eval(&refs(&[k(8, 0x5a), Value::x(1)])).unwrap(),
            vec![Value::x(8)]
        );
        // A gate holding no value matches no enable bit, so the switch is open — a definite
        // answer, not a floating read (CE pushes Z here). The part is still its own
        // behaviour kind because the **data** is what a halt names when it *is* closed.
        assert_eq!(
            t.eval(&refs(&[k(8, 0x5a), Value::z(1)])).unwrap(),
            vec![Value::z(8)]
        );
        assert_eq!(
            t.eval(&refs(&[Value::z(8), k(1, 1)])),
            Err(FloatingRead::at("in"))
        );
    }

    #[test]
    fn controlled_buffer_enables_only_on_a_driven_one() {
        let b = mk("wiring.controlled-buffer", json!({"bitsize": 8}));
        assert_eq!(
            b.eval(&refs(&[k(8, 0x5a), k(1, 1)])).unwrap(),
            vec![k(8, 0x5a)]
        );
        assert_eq!(
            b.eval(&refs(&[k(8, 0x5a), k(1, 0)])).unwrap(),
            vec![Value::z(8)]
        );
        // A floating enable is **disabled** in CE (`ControlledBuffer.valueChanged` tests
        // `== State.ONE`), so the part drives nothing and the net belongs to its other
        // writers. Consuming the enable first turned that into an invented `X` on the net.
        assert_eq!(
            b.eval(&refs(&[k(8, 0x5a), Value::z(1)])).unwrap(),
            vec![Value::z(8)]
        );
        // en = X still means "might be on": the data is consumed, output unknown.
        assert_eq!(
            b.eval(&refs(&[k(8, 0x5a), Value::x(1)])).unwrap(),
            vec![Value::x(8)]
        );
    }

    #[test]
    fn power_and_ground_drive_a_fixed_bit() {
        // UI_OVERHAUL §71: fixed 1-bit sources, nothing to configure.
        assert_eq!(
            mk("wiring.power", json!({})).eval(&[]).unwrap(),
            vec![k(1, 1)]
        );
        assert_eq!(
            mk("wiring.ground", json!({})).eval(&[]).unwrap(),
            vec![k(1, 0)]
        );
    }

    #[test]
    fn register_latches_and_holds() {
        let mut r = reg();
        assert_eq!(r.eval(&[]).unwrap(), vec![k(8, 0)]); // powers on at 0
                                                         // Latch when enabled.
        r.rising_edge(&refs(&reg_ins(k(8, 42), k(1, 1)))).unwrap();
        assert_eq!(r.eval(&[]).unwrap(), vec![k(8, 42)]);
        // Hold when disabled (D floats — not consumed).
        r.rising_edge(&refs(&reg_ins(Value::z(8), k(1, 0))))
            .unwrap();
        assert_eq!(r.eval(&[]).unwrap(), vec![k(8, 42)]);
        // A wired reset clears it, and wins over a simultaneous enable.
        r.rising_edge(&refs(&reg_ins_rst(k(8, 99), k(1, 1), k(1, 1))))
            .unwrap();
        assert_eq!(r.eval(&[]).unwrap(), vec![k(8, 0)]);
        // A driven 0 is deasserted: back to latching.
        r.rising_edge(&refs(&reg_ins_rst(k(8, 42), k(1, 1), k(1, 0))))
            .unwrap();
        assert_eq!(r.eval(&[]).unwrap(), vec![k(8, 42)]);
    }

    #[test]
    fn register_reset_is_level_sensitive() {
        let mut r = reg();
        r.rising_edge(&refs(&reg_ins(k(8, 42), k(1, 1)))).unwrap();
        // Reset asserted **with no clock edge**: CE's `Register.valueChanged` pushes 0 at
        // once, so the combinationally-read output is already low (the engine's `react`
        // stores the 0 too — see delay.rs).
        assert_eq!(
            r.eval(&refs(&reg_ins_rst(k(8, 7), k(1, 1), k(1, 1))))
                .unwrap(),
            vec![k(8, 0)]
        );
        // Only an exact 1 resets (CE tests `== State.ONE`): X/Z leave the value alone.
        let held = *r.register_value().unwrap();
        assert_eq!(
            r.eval(&refs(&reg_ins_rst(k(8, 7), k(1, 1), Value::x(1))))
                .unwrap(),
            vec![held]
        );
    }

    #[test]
    fn register_floating_and_unknown_controls() {
        let mut r = reg();
        // D floats while enabled at the edge → halt naming the pin (§4.1).
        assert_eq!(
            r.rising_edge(&refs(&reg_ins(Value::z(8), k(1, 1)))),
            Err(FloatingRead::at("d"))
        );
        // Floating control inputs halt.
        assert_eq!(
            r.rising_edge(&refs(&reg_ins(k(8, 1), Value::z(1)))),
            Err(FloatingRead::at("en"))
        );
        // Unknown enable → state unknown.
        r.rising_edge(&refs(&reg_ins(k(8, 5), Value::x(1))))
            .unwrap();
        assert_eq!(r.eval(&[]).unwrap(), vec![Value::x(8)]);
        // ...but en=X with a floating D halts (D might be latched).
        assert_eq!(
            r.rising_edge(&refs(&reg_ins(Value::z(8), Value::x(1)))),
            Err(FloatingRead::at("d"))
        );
        // rst=X → state unknown (whether it reset is unknowable).
        r.rising_edge(&refs(&reg_ins_rst(k(8, 1), k(1, 1), Value::x(1))))
            .unwrap();
        assert_eq!(r.eval(&[]).unwrap(), vec![Value::x(8)]);
        // A floating rst halts like a floating `d`: nobody said what it is, and the engine
        // will not guess (v6 — it used to read `Z` as deasserted, which made an engine rule
        // load-bearing for the converter).
        assert_eq!(
            r.rising_edge(&refs(&reg_ins_rst(k(8, 7), k(1, 1), Value::z(1)))),
            Err(FloatingRead::at("rst"))
        );
    }

    #[test]
    fn z_compat_mirrors_ce_reads_and_refuses_the_unknown() {
        let z1 = Value::z(1);
        let one1 = Value::from_u64(1, 1);
        // A controlled buffer reads a floating enable as disabled.
        let cb = mk("wiring.controlled-buffer", json!({"bitsize": 1}));
        assert_eq!(cb.z_compat("en", &z1, &[&z1]), Some(Value::zero(1)));
        // A register reads a floating enable as enabled, and a floating clk/rst as clear.
        let r = reg();
        let ins = [&Value::z(8), &z1, &z1, &z1];
        assert_eq!(r.z_compat("en", &z1, &ins), Some(one1));
        assert_eq!(r.z_compat("rst", &z1, &ins), Some(Value::zero(1)));
        // A gate folds `Z` as 0 while another input bit is definite...
        let g = mk("gate.and", json!({}));
        assert_eq!(g.z_compat("in0", &z1, &[&z1, &one1]), Some(Value::zero(1)));
        // ...and drives `Z` when every input bit is `Z` (CE's `isX`).
        assert_eq!(g.z_compat("in0", &z1, &[&z1, &z1]), None);
        // A propagator and an unknown part are left to the engine's `X` (None), exactly
        // like the converter's `_ce_coalesce_pin`.
        let cmp = mk("arith.comparator", json!({"bitsize": 4}));
        let z4 = Value::z(4);
        assert_eq!(cmp.z_compat("a", &z4, &[&z4, &z4]), None);
        // A priority decoder's line reads as **0**, not as a floating halt: CE's
        // `PriorityEncoder.valueChanged` scans for `== State.ONE` and skips everything
        // else, so a `Z` line is "not asserted", exactly like a 0. Substituting 0 lets the
        // eval's scan run to the `highest == -1` branch when nothing asserts — which is a
        // *definite* valid=0, en_out=1, not the all-`Z` `all_z_outputs` would push.
        let pd = mk("plexers.priority-decoder", json!({"inputBits": 4}));
        let pd_ins = [&z1, &z1, &z1, &z1, &Value::zero(1)];
        assert_eq!(pd.z_compat("in0", &z1, &pd_ins), Some(Value::zero(1)));
        // The enable is a separate pin: `en_in` does not start with `in`, and it never
        // consumes anyway, so it is not a coalescing case.
        assert_eq!(pd.z_compat("en_in", &z1, &pd_ins), None);
    }

    // ---- RAM / ROM -------------------------------------------------------

    #[test]
    fn ram_write_read_and_floating_rules() {
        let mut ram = mk("mem.ram", json!({"bitsize": 8, "depth": 16}));
        assert!(ram.is_clocked());
        // Powers on UNKNOWN (docs/format-v2.md §9): an unwritten word reads X, and
        // the write below is what makes it defined.
        assert_eq!(
            ram.eval(&refs(&[k(4, 5), k(8, 0), k(1, 0), k(1, 0)]))
                .unwrap(),
            vec![Value::x(8)]
        );
        // Write 77 @ 5 on the edge (ins order: addr, din, we, clk, rst).
        ram.rising_edge(&refs(&ram_ins(k(4, 5), k(8, 77), k(1, 1))))
            .unwrap();
        assert_eq!(
            ram.eval(&refs(&[k(4, 5), k(8, 0), k(1, 0), k(1, 0)]))
                .unwrap(),
            vec![k(8, 77)]
        );
        // we=0: no write.
        ram.rising_edge(&refs(&ram_ins(k(4, 5), k(8, 99), k(1, 0))))
            .unwrap();
        assert_eq!(
            ram.eval(&refs(&[k(4, 5), k(8, 0), k(1, 0), k(1, 0)]))
                .unwrap(),
            vec![k(8, 77)]
        );
        // din floats during a write → halt; din floats with we=0 → fine.
        assert_eq!(
            ram.rising_edge(&refs(&ram_ins(k(4, 5), Value::z(8), k(1, 1)))),
            Err(FloatingRead::at("din"))
        );
        ram.rising_edge(&refs(&ram_ins(k(4, 5), Value::z(8), k(1, 0))))
            .unwrap();
        // A floating rst halts too (v6): it is an input like any other, and nobody said what
        // it is. A design that wants a deasserted reset drives a 0 — what the transpiler
        // writes, and what the loader materialises for a file written under the old rule.
        assert_eq!(
            ram.rising_edge(&refs(&[k(4, 5), k(8, 1), k(1, 1), k(1, 1), Value::z(1)])),
            Err(FloatingRead::at("rst"))
        );
        // addr floats during read → halt (async read is always accessing).
        assert_eq!(
            ram.eval(&refs(&[Value::z(4), k(8, 0), k(1, 0), k(1, 0)])),
            Err(FloatingRead::at("addr"))
        );
        // X address reads X; we=X writes X.
        assert_eq!(
            ram.eval(&refs(&[Value::x(4), k(8, 0), k(1, 0), k(1, 0)]))
                .unwrap(),
            vec![Value::x(8)]
        );
        ram.rising_edge(&refs(&ram_ins(k(4, 6), k(8, 42), Value::x(1))))
            .unwrap();
        assert_eq!(
            ram.eval(&refs(&[k(4, 6), k(8, 0), k(1, 0), k(1, 0)]))
                .unwrap(),
            vec![Value::x(8)]
        );
        // we floats at the edge → halt (we is consumed before rst, which is driven here).
        assert_eq!(
            ram.rising_edge(&refs(&ram_ins(k(4, 5), k(8, 1), Value::z(1)))),
            Err(FloatingRead::at("we"))
        );
        // rst=1 on the edge clears every word, and wins over a write.
        ram.rising_edge(&refs(&[k(4, 5), k(8, 200), k(1, 1), k(1, 1), k(1, 1)]))
            .unwrap();
        assert_eq!(
            ram.eval(&refs(&[k(4, 5), k(8, 0), k(1, 0), k(1, 0)]))
                .unwrap(),
            vec![k(8, 0)]
        );
    }

    #[test]
    fn ram_past_end_address() {
        // depth 3 is rejected by validation (not a power of two); this
        // exercises the defensive path through the lenient constructor —
        // addr width 2 can address word 3, which does not exist.
        let mut ram = mk("mem.ram", json!({"bitsize": 8, "depth": 3}));
        assert_eq!(
            ram.eval(&refs(&[k(2, 3), k(8, 0), k(1, 0), k(1, 0)]))
                .unwrap(),
            vec![Value::x(8)] // read past end → X
        );
        ram.rising_edge(&refs(&ram_ins(k(2, 3), k(8, 9), k(1, 1))))
            .unwrap(); // write dropped
        assert_eq!(
            ram.eval(&refs(&[k(2, 3), k(8, 0), k(1, 0), k(1, 0)]))
                .unwrap(),
            vec![Value::x(8)]
        );
    }

    #[test]
    fn memory_contents_and_autograder_access() {
        let ram = mk(
            "mem.ram",
            json!({"bitsize": 8, "depth": 4, "contents": "2-2a 7f"}),
        );
        assert_eq!(ram.memory_len(), Some(4));
        assert_eq!(ram.memory_word(0), Some(k(8, 0x2a)));
        assert_eq!(ram.memory_word(1), Some(k(8, 0x2a)));
        assert_eq!(ram.memory_word(2), Some(k(8, 0x7f)));
        // The image ("2-2a 7f") defines words 0..2; word 3 is unknown, not zero.
        assert_eq!(ram.memory_word(3), Some(Value::x(8)));
        // ROM reads via eval; autograder word access works the same.
        let rom = mk(
            "mem.rom",
            json!({"bitsize": 16, "depth": 4, "contents": "10"}),
        );
        assert_eq!(rom.memory_word(0), Some(k(16, 0x10)));
        assert_eq!(rom.eval(&refs(&[k(2, 0)])).unwrap(), vec![k(16, 0x10)]);
        // An unknown address leaves the ROM **inert** (all-`Z`), matching CE's
        // `ROM.valueChanged`; driving `X` would poison a shared microcode bus.
        assert_eq!(rom.eval(&refs(&[Value::x(2)])).unwrap(), vec![Value::z(16)]);
        assert_eq!(
            rom.eval(&refs(&[Value::z(2)])),
            Err(FloatingRead::at("addr"))
        );
        // Bulk image load (autoload / --load path).
        let mut ram = mk("mem.ram", json!({"bitsize": 8, "depth": 4}));
        ram.load_words(&[1, 2, 3, 4, 5]).unwrap(); // extra ignored
        assert_eq!(ram.memory_word(3), Some(k(8, 4)));
        ram.set_memory_word(1, k(8, 0xEE));
        assert_eq!(ram.memory_word(1), Some(k(8, 0xEE)));
    }

    // ---- Wiring / IO basics --------------------------------------------

    #[test]
    fn sources_sinks_and_poking() {
        // Constant.
        let c = mk("wiring.constant", json!({"bitsize": 8, "value": "a5"}));
        assert_eq!(c.eval(&[]).unwrap(), vec![k(8, 0xA5)]);

        // Clock mirrors the global phase.
        let mut clk = mk("wiring.clock", json!({}));
        assert_eq!(clk.eval(&[]).unwrap(), vec![k(1, 0)]);
        clk.set_phase(true);
        assert_eq!(clk.eval(&[]).unwrap(), vec![k(1, 1)]);

        // Input pin holds its poked value; output pin is a pure sink.
        let mut pin = mk("wiring.pin", json!({"bitsize": 8}));
        pin.set_pin_value(k(8, 0x3C));
        assert_eq!(pin.eval(&[]).unwrap(), vec![k(8, 0x3C)]);
        let opin = mk("wiring.pin", json!({"bitsize": 8, "isOutput": true}));
        assert_eq!(opin.eval(&[&k(8, 0xFF)]).unwrap(), vec![] as Vec<Value>);

        // Button.
        let mut btn = mk("io.button", json!({}));
        assert_eq!(btn.eval(&[]).unwrap(), vec![k(1, 0)]);
        btn.set_pressed(true);
        assert_eq!(btn.eval(&[]).unwrap(), vec![k(1, 1)]);

        // Probe/LED/hex display: observe only — a floating net shown on a
        // probe is legal (§4.1: idle buses display Z) and must not halt.
        // (The LED is a fixed 1-bit indicator, so it takes no `bitsize`.)
        for (t, attrs) in [
            ("wiring.probe", json!({"bitsize": 8})),
            ("io.led", json!({})),
            ("io.hexdisplay", json!({"bitsize": 8})),
        ] {
            let p = mk(t, attrs);
            let z = Value::z(8);
            assert_eq!(p.eval(&[&z]).unwrap(), vec![] as Vec<Value>);
        }

        // Subcircuits have no behavior (inlined at netlist build).
        let attrs = json!({"circuit": "alu"});
        let cfg = crate::components::config("subcircuit", attrs.as_object().unwrap()).unwrap();
        assert!(Behavior::new(&cfg).is_none());
        assert!(from_type_attrs("subcircuit", attrs.as_object().unwrap()).is_none());
    }

    // ---- Timing ----------------------------------------------------------

    #[test]
    fn timing_params_and_override() {
        let table = crate::timing_table::TimingTable::builtin("mips-r2000-2um-v1").unwrap();
        let reg = mk("mem.register", json!({"bitsize": 32}));
        assert_eq!(
            reg.timing(&table),
            Timing {
                prop: 4,
                setup: 2,
                hold: 1,
                access: 0
            }
        );
        let ram = mk("mem.ram", json!({}));
        // 256-word default → 8 address bits → 5 ns base + 2 ns/bit.
        assert_eq!(ram.timing(&table).access, 21);
        assert_eq!(ram.timing(&table).setup, 5);
        let gate = mk("gate.and", json!({}));
        assert_eq!(gate.timing(&table).prop, 2);
        let nand = mk("gate.nand", json!({}));
        assert_eq!(nand.timing(&table).prop, 2);
        let xor = mk("gate.xor", json!({}));
        assert_eq!(xor.timing(&table).prop, 4);
        // Adders scale per bit beyond the first (partial carry lookahead, §4.4).
        let add1 = mk("arith.adder", json!({}));
        assert_eq!(add1.timing(&table).prop, 8);
        let add32 = mk("arith.adder", json!({"bitsize": 32}));
        assert_eq!(add32.timing(&table).prop, 8 + 31);
        // Ideal parts have zero delay.
        let sp = mk(
            "wiring.splitter",
            json!({"busBits": 1, "splits": {"a": [0]}}),
        );
        assert_eq!(sp.timing(&table).prop, 0);
        let bp = mk("debug.breakpoint", json!({"value": "1"}));
        assert_eq!(bp.timing(&table).prop, 0);
    }

    /// A breakpoint is a watcher, not a part of the logic: it evaluates to
    /// nothing, has no delay, and what it *does* do — compare a delivered
    /// value against its target — happens in the engine (`delay.rs`'s
    /// `react`). This is the engine's whole view of it.
    #[test]
    fn breakpoint_is_a_watcher() {
        let bp = mk("debug.breakpoint", json!({"bitsize": 8, "value": "a5"}));
        assert_eq!(bp.breakpoint_value(), Some(&k(8, 0xa5)));
        // No outputs, whether the watched value is known or floating: an
        // observer never fails on a floating input (format-v2 §9).
        assert!(bp.eval(&refs(&[k(8, 0xa5), k(1, 1)])).unwrap().is_empty());
        assert!(bp.eval(&refs(&[Value::z(8), Value::z(1)])).is_ok());
        // …and nothing else looks like one.
        assert_eq!(mk("wiring.probe", json!({})).breakpoint_value(), None);
        assert_eq!(mk("io.led", json!({})).breakpoint_value(), None);
    }
}
