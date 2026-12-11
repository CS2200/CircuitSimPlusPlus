//! Flattened netlist construction (DESIGN.md §4.2 steps 1–2, §5.2 wire
//! rules; BACKEND.md task B3).
//!
//! Pipeline: expand the hierarchy (subcircuits inlined; registers, memory,
//! pins, and I/O stay primitive) while union-find merges pin terminals over
//! wires and junctions → nets; then the load-time net checks: **bitsize
//! agreement** per net (error), plus floating nets and driver counts as
//! computed *facts* (not errors — a net with no enabled drivers is `Z` by
//! design on tri-state buses; consuming `Z` halts at runtime, §4.1).
//!
//! Callers must run `format` validation first (task B2). Construction is
//! defensive (unresolvable references are skipped, never panic — §5.2), but
//! its checks assume a validated document.
//!
//! Determinism (§4.6): expansion is document-order; net IDs are assigned in
//! first-seen order; all maps are `BTreeMap`. The netlist is a pure
//! function of the document.
//!
//! Naming: autograder-visible components (`mem.ram/rom`, `mem.register`,
//! `wiring.probe` with a `name`) are addressable by their *hierarchical
//! name* — the plain `name` at root level, `"instance/id/.../name"` when
//! nested (DESIGN.md §8.2; instance ids guarantee global uniqueness).
//!
//! `net_map` covers **every** expansion: one entry per *(instance path,
//! circuit, net)*, with circuit-relative wire indices (contract v1.4). The
//! root circuit is `instance == ""`. The frontend keys on the pair, so a
//! subcircuit sheet opened *as a specific instance* resolves to that instance's
//! nets — not the definition's, and not another instance's.
//!
//! `pin_map` covers **every** exposed component occurrence and pin, including
//! pins no wire touches: primitive instances, subcircuit INSTANCE pins on the
//! parent sheet (mapped to the net their child interface pin bridges onto), both
//! pins of every `wiring.tunnel` port, and inlined `wiring.pin` components
//! inside subcircuits. Entries carry the defining circuit and document-order
//! `comp_id` of the occurrence, and are emitted in deterministic expansion order
//! with no duplicates. An exposed occurrence whose net would otherwise have no
//! primitive pin (say, an interface pin open on both sides) still gets a net;
//! those nets are allocated after every primitive net, so existing net ids stay
//! stable. Unresolvable references are skipped defensively (a validated document
//! has none).

use std::collections::BTreeMap;

use serde_json::{Map, Value as Json};

use crate::api::{
    CircuitName, CompId, LoadError, LoadErrorKind, NamedComponent, NamedKind, NetId, NetMapEntry,
    PinMapEntry, WireIdx,
};
use crate::components::{self, PinDir, PinSig};
use crate::format::{Circuit, Document, Endpoint};

/// Post-flatten instance cap (DESIGN.md §11).
pub const DEFAULT_INSTANCE_CAP: usize = 1_000_000;

/// Which circuit simulates: `"main"` if present, else the first circuit.
pub fn root_circuit(doc: &Document) -> Option<usize> {
    if doc.circuits.is_empty() {
        None
    } else {
        Some(
            doc.circuits
                .iter()
                .position(|c| c.name == "main")
                .unwrap_or(0),
        )
    }
}

/// Union-find over terminal nodes (union by rank + path halving). Internal
/// shape is irrelevant to determinism — only the equivalence classes
/// matter, and those are order-independent.
struct Uf {
    parent: Vec<u32>,
    rank: Vec<u8>,
}

impl Uf {
    fn new() -> Self {
        Uf {
            parent: Vec::new(),
            rank: Vec::new(),
        }
    }

    fn node(&mut self) -> u32 {
        let id = self.parent.len() as u32;
        self.parent.push(id);
        self.rank.push(0);
        id
    }

    fn find(&mut self, mut x: u32) -> u32 {
        while self.parent[x as usize] != x {
            let next = self.parent[x as usize];
            self.parent[x as usize] = self.parent[next as usize];
            x = next;
        }
        x
    }

    fn union(&mut self, a: u32, b: u32) {
        let (mut ra, mut rb) = (self.find(a), self.find(b));
        if ra == rb {
            return;
        }
        if self.rank[ra as usize] < self.rank[rb as usize] {
            std::mem::swap(&mut ra, &mut rb);
        }
        self.parent[rb as usize] = ra;
        if self.rank[ra as usize] == self.rank[rb as usize] {
            self.rank[ra as usize] += 1;
        }
    }
}

/// A primitive component instance in the flattened design.
#[derive(Debug, Clone)]
pub struct FlatComp {
    /// Unique instance id; index into [`Netlist::comps`].
    pub id: CompId,
    /// Component type string (e.g. `"gate.and"`, `"mem.register"`).
    pub type_: String,
    /// Hierarchical autograder name (see module docs), if the component is
    /// named.
    pub name: Option<String>,
    /// Instance attributes, as given in the document.
    pub attrs: Map<String, Json>,
    /// Pin connections, in the component's pin-signature order.
    pub pins: Vec<PinConn>,
    /// Circuit (by name) whose definition this instance came from.
    pub def_circuit: CircuitName,
    /// Component id within that circuit.
    pub def_id: String,
    /// Index within that circuit's `components` array (LoadError
    /// convention).
    pub def_idx: usize,
    /// Instance path from the root (`"c4/c12"`), empty at root.
    pub inst_path: String,
}

impl FlatComp {
    /// Human-readable location for messages, e.g. `main: c17` or
    /// `alu: c3 (via c10/c4)`.
    pub fn origin(&self) -> String {
        let base = format!("{}: {}", self.def_circuit, self.def_id);
        if self.inst_path.is_empty() {
            base
        } else {
            format!("{base} (via {})", self.inst_path)
        }
    }
}

/// One pin's net connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinConn {
    /// Pin name (from the component's pin signature).
    pub pin: String,
    /// Pin direction (In / Out / InOut).
    pub dir: PinDir,
    /// Pin width in bits.
    pub width: u32,
    /// Net this pin connects to.
    pub net: NetId,
}

/// A derived net (§5.1 — internal only, never stored in files).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Net {
    /// Unique net id; index into [`Netlist::nets`].
    pub id: NetId,
    /// Net width in bits (all attached pins must agree, checked at build).
    pub width: u32,
    /// No driving pin (Out or InOut) at all — the net floats (`Z`).
    pub floating: bool,
    /// Pins that can drive this net (Out and InOut), in comp order.
    pub drivers: Vec<(CompId, String)>,
    /// Pins that consume this net (In and InOut), in comp order.
    pub sinks: Vec<(CompId, String)>,
    /// Total drawn wire length on this net, in grid units (sum of the
    /// polylines of every wire merged into the net, across all inlined
    /// expansions). Kept for STA's structural estimates and documentation;
    /// the delay-aware engine uses the per-sink path delays below.
    pub wire_len: u32,
    /// Per-sink transport delay in grid units, aligned with `sinks`:
    /// the shortest path through the net's wire graph from the nearest
    /// driver to that sink (contract v1.1, F14 — unused stub branches do
    /// not inflate other sinks' delays).
    pub sink_wire_units: Vec<u32>,
    /// Per-driver, per-sink path lengths in grid units (STA's per-path
    /// structural arrivals): `sink_wire_by_driver[i]` is the driver list
    /// index into `drivers` and the per-sink vector aligned with `sinks`.
    pub sink_wire_by_driver: Vec<(u32, Vec<u32>)>,
}

/// The flattened design: primitive instances + derived nets + named access.
#[derive(Debug, Clone)]
pub struct Netlist {
    /// Primitive instances, in expansion order; indexed by `CompId`.
    pub comps: Vec<FlatComp>,
    /// Derived nets; indexed by `NetId`.
    pub nets: Vec<Net>,
    /// Autograder-visible named components (RAM/ROM/register/probe); §8.2.
    /// `comp_id` is the DOCUMENT-ORDER index within `circuit` (contract
    /// v1.1); engines must use [`Netlist::named_flat`] instead.
    pub named: Vec<NamedComponent>,
    /// Engine (post-flatten) ids parallel to [`Netlist::named`]; internal.
    pub named_flat: Vec<CompId>,
    /// Root-circuit wire segments per net, for UI net highlighting.
    pub net_map: Vec<NetMapEntry>,
    /// Every exposed component occurrence's pins in every expansion, open pins
    /// included (UI pin previews). Covers primitive instances, subcircuit
    /// INSTANCE pins on the parent sheet, both pins of every tunnel port, and
    /// inlined `wiring.pin` components. Deterministic and duplicate-free; see
    /// the module docs for the full contract.
    pub pin_map: Vec<PinMapEntry>,
    /// Tunnel labels (`wiring.tunnel.label`), instance-qualified like
    /// [`Netlist::named`] — `"Opcode"` at the root, `"c61/Opcode"` inside an
    /// instance — paired with the net they landed on.
    ///
    /// A name is a *label*, not a merging rule (docs/format-v2.md §9), so the same
    /// name can appear on several nets (one per subcircuit instance) and one net can
    /// carry several names; this keeps every pairing rather than collapsing them.
    /// The old tool's tracer reads these as **tunnels** by label, so this is what
    /// lets the engine answer the same question per cycle (`PROBE_NETS`,
    /// `csim nets --label`).
    pub labelled: Vec<(String, NetId)>,
    /// Subcircuit interface pins that landed on a net, as *(net, instance path,
    /// crossing)* — the flattened **boundary**. See
    /// [`Netlist::driver_visible`] for why this is not merely bookkeeping.
    pub boundaries: Vec<(NetId, String, Boundary)>,
    /// Net-indexed `true` where [`Netlist::boundaries`] has an entry, so
    /// [`Netlist::driver_visible`] — which sits on the resolution hot path — costs one
    /// load for the nets that have no boundary, which is almost all of them.
    pub has_boundary: Vec<bool>,
    /// [`Netlist::boundaries`] grouped by net and instance as
    /// *(instance path, has an input pin, has an output pin)* — the shape
    /// [`Netlist::driver_visible`] needs, precomputed because it is read per delivery.
    pub boundary_groups: Vec<Vec<(String, bool, bool)>>,
    /// Index of the root circuit in the document's `circuits` array (see
    /// [`root_circuit`]).
    pub root: usize,
}

/// Which way a subcircuit interface pin crosses: an **input** pin carries
/// outside → inside, an **output** pin inside → outside (the format has no
/// inout; `wiring.pin`'s `isOutput` attr, absent = input).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Boundary {
    /// Outside → inside.
    Input,
    /// Inside → outside.
    Output,
}

impl Netlist {
    /// Nets carrying a labelled wire called `label` — an exact match, or a
    /// `/`-suffix within an instance (`"Opcode"` finds `"c61/Opcode"`), the same
    /// rule the named-component lookup uses. A name is a label, not a merging
    /// rule, so there can be more than one (one per subcircuit instance); the
    /// caller decides how strict to be.
    pub fn net_ids_of_label(&self, label: &str) -> Vec<NetId> {
        let suffix = format!("/{label}");
        let mut out: Vec<NetId> = Vec::new();
        for (n, net) in &self.labelled {
            if (n == label || n.ends_with(&suffix)) && !out.contains(net) {
                out.push(*net);
            }
        }
        out
    }

    /// The first label on `net`, if any (instance-qualified). One net can carry
    /// several names — two wires joined by geometry, or a name reused for the same
    /// bus inside a subcircuit — so this is a representative, not the only one; use
    /// [`Netlist::labels_of_net`] when all of them matter.
    pub fn label_of_net(&self, net: NetId) -> Option<&str> {
        self.labels_of_net(net).into_iter().next()
    }

    /// Every label on `net`, in wire order (instance-qualified). Duplicate
    /// pairings (several ports in one tunnel group) are collapsed.
    pub fn labels_of_net(&self, net: NetId) -> Vec<&str> {
        let mut out: Vec<&str> = Vec::new();
        for (name, n) in &self.labelled {
            if *n == net && !out.contains(&name.as_str()) {
                out.push(name.as_str());
            }
        }
        out
    }

    /// Whether `driver_path`'s drive reaches a reader on `reader_path` for `net`.
    ///
    /// The old tool keeps a subcircuit's inner nets in a **separate `CircuitState`** and
    /// joins them to the outside by value copies across the interface pins — and
    /// **`Subcircuit` is explicit about the two directions** (`simulator/components/Subcircuit.java`):
    ///
    /// ```java
    /// // init: an OUTPUT pin (not input) pushes the inner value to the outer port
    /// if (!pin.isInput()) { pin.addChangeListener(subcircuitState, (p, st, v) -> circuitState.pushValue(port, v)); }
    /// // valueChanged: an INPUT pin pushes the outer value into the inner net
    /// if (pin.isInput()) subcircuitState.pushValue(pin.getPort(0), value);
    /// ```
    ///
    /// So an input pin injects the **outside value in** and an output pin the **inside
    /// value out**, and a net carrying *both* is bridged **both ways**. A crossing is
    /// one-way only when the net has a pin on one side and not the other — which is the
    /// whole rule, and applying the two directions independently is what flipped 27
    /// designs to fail on the first attempt (docs/bugs.md, Round 17).
    ///
    /// Flattening unions the two sides into one net, so this is where the direction has
    /// to be restored. A net with no boundary on it, which is almost all of them, is
    /// never filtered.
    pub fn driver_visible(&self, net: NetId, driver_path: &str, reader_path: &str) -> bool {
        let Some(groups) = self.boundary_groups.get(net.idx()) else {
            return true;
        };
        for (inst, has_in, has_out) in groups {
            let d_in = inside_instance(driver_path, inst);
            let r_in = inside_instance(reader_path, inst);
            if d_in == r_in {
                continue; // both sides the same — the boundary is not between them
            }
            let across_outward = d_in; // driver inside, reader outside
            if across_outward && *has_in && !*has_out {
                // An input pin with no output pin on this net: outside -> inside only.
                return false;
            }
            if !across_outward && *has_out && !*has_in {
                // An output pin with no input pin: inside -> outside only.
                return false;
            }
        }
        true
    }

    /// Engine (post-flatten) id of a named component — the internal
    /// companion of the contract-facing [`Netlist::named`] registry.
    pub fn named_engine_id(&self, name: &str) -> Option<CompId> {
        self.named
            .iter()
            .position(|n| n.name == name)
            .map(|i| self.named_flat[i])
    }

    /// Map an engine (post-flatten) component to its document identity:
    /// the circuit that defines it and its document-order index within
    /// that circuit's `components` array (contract v1.1 CompId rule).
    pub fn doc_id(&self, flat: CompId) -> (CircuitName, CompId) {
        let fc = &self.comps[flat.idx()];
        (fc.def_circuit.clone(), CompId(fc.def_idx as u32))
    }

    /// Map an engine component to the document-order id used in
    /// `sim_halted.details` (contract v1.1): its own index when it lives
    /// in the root circuit, else the root-circuit index of the enclosing
    /// subcircuit INSTANCE (v1 UI highlights root-sheet only).
    pub fn root_sheet_comp(&self, flat: CompId) -> CompId {
        let fc = &self.comps[flat.idx()];
        if fc.inst_path.is_empty() {
            return CompId(fc.def_idx as u32);
        }
        let top = fc.inst_path.split('/').next().unwrap_or("");
        // The first path segment is a component id in the root circuit.
        self.comps
            .iter()
            .find(|c| c.inst_path.is_empty() && c.def_id == top)
            .map(|c| CompId(c.def_idx as u32))
            .unwrap_or(CompId(fc.def_idx as u32))
    }
}

/// Build a netlist from a validated document (instance cap §11).
pub fn build(doc: &Document) -> Result<Netlist, Vec<LoadError>> {
    build_with_cap(doc, DEFAULT_INSTANCE_CAP)
}

/// As [`build`], with a caller-chosen instance cap (tests, §11 tuning).
pub fn build_with_cap(doc: &Document, cap: usize) -> Result<Netlist, Vec<LoadError>> {
    build_from_root(doc, root_circuit(doc), cap)
}

/// Build a netlist for one chosen circuit as the interactive simulation root.
/// The autograder always uses [`build`] (`main`); the editor uses this to let a
/// subcircuit definition be simulated on its own, with its input pins poked as
/// root inputs (the old CircuitSim behaviour).
pub fn build_with_root(doc: &Document, root: Option<&str>) -> Result<Netlist, Vec<LoadError>> {
    let root_index = match root {
        Some(name) => match doc.circuits.iter().position(|circuit| circuit.name == name) {
            Some(index) => Some(index),
            None => {
                return Err(vec![LoadError {
                    kind: LoadErrorKind::Other,
                    message: format!("simulation root circuit '{name}' does not exist"),
                    circuit: String::new(),
                    comp_id: None,
                    wire_idx: None,
                }])
            }
        },
        None => root_circuit(doc),
    };
    build_from_root(doc, root_index, DEFAULT_INSTANCE_CAP)
}

fn build_from_root(
    doc: &Document,
    root: Option<usize>,
    cap: usize,
) -> Result<Netlist, Vec<LoadError>> {
    let Some(root) = root else {
        return Err(vec![LoadError {
            kind: LoadErrorKind::Other,
            message: "document has no circuits".to_string(),
            circuit: String::new(),
            comp_id: None,
            wire_idx: None,
        }]);
    };

    let mut ex = Expander::new(doc, cap);
    let mut path = Vec::new();
    ex.expand(root, &mut path, true);
    if !ex.errors.is_empty() {
        return Err(ex.errors);
    }

    let Expander {
        mut uf,
        insts,
        inst_wire_nodes,
        inst_wire_names,
        tunnel_labels,
        boundary_nodes,
        wire_len_nodes,
        wire_recs,
        pin_pending,
        ..
    } = ex;

    // ---- Derive nets: first-seen class → next NetId, in instance order.
    let mut net_of_root: BTreeMap<u32, NetId> = BTreeMap::new();
    let mut nets: Vec<Net> = Vec::new();
    let mut pin_widths: Vec<Vec<(u32, CompId, String)>> = Vec::new(); // per net
    let mut comps: Vec<FlatComp> = Vec::with_capacity(insts.len());
    // UF terminal node per (comp, pin slot) — the wire graph's endpoints.
    let mut terminal_of: Vec<Vec<u32>> = Vec::with_capacity(insts.len());

    for (inst_idx, inst) in insts.iter().enumerate() {
        let comp_id = CompId(inst_idx as u32);
        terminal_of.push(inst.pin_nodes.clone());
        let mut pins = Vec::with_capacity(inst.sigs.len());
        for (pidx, sig) in inst.sigs.iter().enumerate() {
            let class = uf.find(inst.pin_nodes[pidx]);
            let net = *net_of_root.entry(class).or_insert_with(|| {
                nets.push(Net {
                    id: NetId(nets.len() as u32),
                    width: sig.width,
                    floating: false,
                    drivers: Vec::new(),
                    sinks: Vec::new(),
                    wire_len: 0,
                    sink_wire_units: Vec::new(),
                    sink_wire_by_driver: Vec::new(),
                });
                pin_widths.push(Vec::new());
                NetId(nets.len() as u32 - 1)
            });
            let n = &mut nets[net.idx()];
            match sig.dir {
                PinDir::Out => n.drivers.push((comp_id, sig.name.clone())),
                PinDir::In => n.sinks.push((comp_id, sig.name.clone())),
                PinDir::InOut => {
                    n.drivers.push((comp_id, sig.name.clone()));
                    n.sinks.push((comp_id, sig.name.clone()));
                }
            }
            pin_widths[net.idx()].push((sig.width, comp_id, sig.name.clone()));
            pins.push(PinConn {
                pin: sig.name.clone(),
                dir: sig.dir,
                width: sig.width,
                net,
            });
        }
        comps.push(FlatComp {
            id: comp_id,
            type_: inst.type_.clone(),
            name: inst.name.clone(),
            attrs: inst.attrs.clone(),
            pins,
            def_circuit: inst.def_circuit.clone(),
            def_id: inst.def_id.clone(),
            def_idx: inst.def_idx,
            inst_path: inst.inst_path.clone(),
        });
    }

    // ---- Nets for exposed pins that have no primitive pin on their class: a
    // fully open subcircuit interface pin, an unwired tunnel port, or an
    // inlined wiring.pin nothing reaches. They are user-visible occurrences the
    // UI previews, so each must resolve to a real NetId. Allocating after every
    // primitive net keeps existing net ids (and therefore the wire contract)
    // stable; these nets simply have no pins of their own yet.
    for pending in &pin_pending {
        let class = uf.find(pending.node);
        net_of_root.entry(class).or_insert_with(|| {
            let net = NetId(nets.len() as u32);
            nets.push(Net {
                id: net,
                width: pending.width,
                floating: true,
                drivers: Vec::new(),
                sinks: Vec::new(),
                wire_len: 0,
                sink_wire_units: Vec::new(),
                sink_wire_by_driver: Vec::new(),
            });
            pin_widths.push(Vec::new());
            net
        });
    }

    // ---- Every pin → net, open pins included. The UI uses this for live pin
    // previews, where "no wire" must still read the engine's driven value.
    let mut pin_map: Vec<PinMapEntry> = Vec::new();
    for comp in &comps {
        for pin in &comp.pins {
            pin_map.push(PinMapEntry {
                net: pin.net,
                instance: comp.inst_path.clone(),
                circuit: comp.def_circuit.clone(),
                comp_id: CompId(comp.def_idx as u32),
                pin: pin.pin.clone(),
            });
        }
    }
    // Then the exposed occurrences that dissolve during flattening. They are
    // disjoint from `comps`, so this cannot duplicate a primitive pin. Order is
    // expansion (document) order, making the list deterministic.
    for pending in &pin_pending {
        let class = uf.find(pending.node);
        pin_map.push(PinMapEntry {
            net: net_of_root[&class],
            instance: pending.instance.clone(),
            circuit: pending.circuit.clone(),
            comp_id: CompId(pending.comp_idx as u32),
            pin: pending.pin.clone(),
        });
    }

    // ---- Attribute drawn wire lengths to nets (transport delays, §4.3).
    for (node, len) in &wire_len_nodes {
        let class = uf.find(*node);
        if let Some(net) = net_of_root.get(&class) {
            nets[net.idx()].wire_len += len;
        }
    }

    // ---- Per-sink wire path lengths (contract v1.1, F14): build each
    // net's wire graph (pins + junction nodes, segments as weighted
    // edges) and compute driver→sink shortest paths.
    {
        let mut graphs = WireGraphs {
            uf: &mut uf,
            recs: &wire_recs,
            net_of_root: &net_of_root,
        };
        graphs.compute(&mut nets, &comps, &terminal_of);
    }

    // ---- Checks: bitsize agreement, floating.
    let mut errors = Vec::new();
    for (nidx, votes) in pin_widths.iter().enumerate() {
        let width = nets[nidx].width;
        if votes.iter().any(|(w, _, _)| *w != width) {
            let mut locs: Vec<String> = Vec::new();
            for (w, comp, pin) in votes {
                if locs.len() < 6 {
                    locs.push(format!("{}.{} ({w} bits)", comps[comp.idx()].origin(), pin));
                }
            }
            if votes.len() > 6 {
                locs.push(format!("… and {} more", votes.len() - 6));
            }
            let (first_comp, _) = {
                let (_, c, _) = &votes[0];
                (*c, ())
            };
            errors.push(LoadError {
                kind: LoadErrorKind::BitsizeMismatch,
                message: format!("net connects pins of different widths: {}", locs.join(", ")),
                circuit: comps[first_comp.idx()].def_circuit.clone(),
                comp_id: Some(CompId(comps[first_comp.idx()].def_idx as u32)),
                wire_idx: None,
            });
        }
        let floating = nets[nidx].drivers.is_empty();
        nets[nidx].floating = floating;
    }
    if !errors.is_empty() {
        return Err(errors);
    }

    // ---- Named access (hierarchical names; §8.2). The wire-facing
    // `comp_id` is the DOCUMENT-ORDER index within the defining circuit
    // (contract v1.1); `named_flat` keeps the engine ids in parallel.
    let mut named = Vec::new();
    let mut named_flat = Vec::new();
    for (inst_idx, inst) in insts.iter().enumerate() {
        let kind = match inst.type_.as_str() {
            "mem.ram" => Some(NamedKind::Ram),
            "mem.rom" => Some(NamedKind::Rom),
            "mem.register" => Some(NamedKind::Register),
            "wiring.probe" => Some(NamedKind::Probe),
            _ => None,
        };
        if let (Some(kind), Some(name)) = (kind, &inst.name) {
            let name = if inst.inst_path.is_empty() {
                name.clone()
            } else {
                format!("{}/{name}", inst.inst_path)
            };
            // The pin whose net carries this component's value for the UI. It
            // has a net even when nothing is wired to it (every pin does), so a
            // readout survives an open output (contract v1.2).
            let value_pin = match kind {
                NamedKind::Register => "q",
                NamedKind::Ram => "dout",
                NamedKind::Rom => "out",
                NamedKind::Probe => "in",
            };
            let value_net = comps[inst_idx]
                .pins
                .iter()
                .find(|p| p.pin == value_pin)
                .map(|p| p.net);
            named.push(NamedComponent {
                name,
                kind,
                circuit: inst.def_circuit.clone(),
                comp_id: CompId(inst.def_idx as u32),
                value_net,
            });
            named_flat.push(CompId(inst_idx as u32));
        }
    }

    // ---- net_map: (instance, circuit) wires → nets (UI net highlighting and,
    // for a subcircuit sheet opened as a specific instance, its values). One
    // entry per (instance, circuit, net); `wires` are circuit-relative.
    let mut net_map: Vec<NetMapEntry> = Vec::new();
    let mut labelled: Vec<(String, NetId)> = Vec::new();
    let mut boundaries: Vec<(NetId, String, Boundary)> = Vec::new();
    for (node, inst_path, cross) in &boundary_nodes {
        let class = uf.find(*node);
        if let Some(&net) = net_of_root.get(&class) {
            boundaries.push((net, inst_path.clone(), *cross));
        }
    }
    let mut has_boundary = vec![false; nets.len()];
    let mut boundary_groups: Vec<Vec<(String, bool, bool)>> = vec![Vec::new(); nets.len()];
    for (net, inst, cross) in &boundaries {
        has_boundary[net.idx()] = true;
        let groups = &mut boundary_groups[net.idx()];
        match groups.iter_mut().find(|(i, _, _)| i == inst) {
            Some(g) => match cross {
                Boundary::Input => g.1 = true,
                Boundary::Output => g.2 = true,
            },
            None => groups.push((
                inst.clone(),
                *cross == Boundary::Input,
                *cross == Boundary::Output,
            )),
        }
    }
    for (exp_idx, (instance, circuit, nodes)) in inst_wire_nodes.iter().enumerate() {
        let names = &inst_wire_names[exp_idx];
        let mut by_net: BTreeMap<NetId, Vec<WireIdx>> = BTreeMap::new();
        for (widx, node) in nodes.iter().enumerate() {
            if let Some(node) = node {
                let class = uf.find(*node);
                if let Some(&net) = net_of_root.get(&class) {
                    by_net.entry(net).or_default().push(WireIdx(widx as u32));
                }
            }
        }
        for (net, wires) in by_net {
            // Every label on the net, instance-qualified the same way the named
            // registry is, so a tunnel resolves identically to a register.
            for w in &wires {
                if let Some(Some(name)) = names.get(w.idx()) {
                    let qualified = if instance.is_empty() {
                        name.clone()
                    } else {
                        format!("{instance}/{name}")
                    };
                    labelled.push((qualified, net));
                }
            }
            net_map.push(NetMapEntry {
                net,
                instance: instance.clone(),
                circuit: circuit.clone(),
                wires,
            });
        }
    }

    // Tunnel ports are first-class labelled connectivity. Their two pins are
    // one node, so the label lands on the net that the port's local side sees.
    for (label, node) in tunnel_labels {
        let class = uf.find(node);
        if let Some(&net) = net_of_root.get(&class) {
            labelled.push((label, net));
        }
    }

    Ok(Netlist {
        comps,
        nets,
        named,
        named_flat,
        net_map,
        pin_map,
        labelled,
        boundaries,
        has_boundary,
        boundary_groups,
        root,
    })
}

/// Collect every memory (`mem.ram`/`mem.rom`) carrying a nonempty
/// `autoload` attr, addressed by its **hierarchical** name (contract
/// v1.1, F12 — e.g. `u1/imem` for a memory nested in an instance), with
/// its raw autoload path. Paths are resolved/sandboxed by the caller
/// (the CLI owns file access, §11). Shares the expander's traversal, so
/// names always match the netlist's `named` registry.
pub fn autoload_memories(doc: &Document) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Some(root) = root_circuit(doc) else {
        return out;
    };
    let circuit_by_name: BTreeMap<&str, usize> = doc
        .circuits
        .iter()
        .enumerate()
        .map(|(i, c)| (c.name.as_str(), i))
        .collect();
    let mut stack: Vec<(usize, String)> = vec![(root, String::new())];
    let mut visited_guard = 0usize;
    while let Some((cidx, path)) = stack.pop() {
        // The hierarchy is acyclic (validated); the guard only protects
        // the lenient unvalidated path.
        visited_guard += 1;
        if visited_guard > 1_000_000 {
            break;
        }
        let mut children = Vec::new();
        for comp in &doc.circuits[cidx].components {
            if comp.type_ == "subcircuit" {
                if let Some(target) = comp.attrs.get("circuit").and_then(|v| v.as_str()) {
                    if let Some(&tidx) = circuit_by_name.get(target) {
                        let child = if path.is_empty() {
                            comp.id.clone()
                        } else {
                            format!("{path}/{}", comp.id)
                        };
                        children.push((tidx, child));
                    }
                }
                continue;
            }
            if !matches!(comp.type_.as_str(), "mem.ram" | "mem.rom") || comp.name.is_empty() {
                continue;
            }
            if let Some(auto) = comp.attrs.get("autoload").and_then(|v| v.as_str()) {
                if auto.is_empty() {
                    continue;
                }
                let name = if path.is_empty() {
                    comp.name.clone()
                } else {
                    format!("{path}/{}", comp.name)
                };
                out.push((name, auto.to_string()));
            }
        }
        // Document order: the stack pops last-in-first-out.
        for child in children.into_iter().rev() {
            stack.push(child);
        }
    }
    out
}

/// Is `path` the instance `inst` itself or something inside it?
fn inside_instance(path: &str, inst: &str) -> bool {
    path == inst
        || (path.len() > inst.len()
            && path.as_bytes()[inst.len()] == b'/'
            && path.starts_with(inst))
}

/// A primitive instance under construction (pins already have UF nodes).
struct InstBuild {
    type_: String,
    name: Option<String>,
    attrs: Map<String, Json>,
    sigs: Vec<PinSig>,
    pin_nodes: Vec<u32>,
    def_circuit: String,
    def_id: String,
    def_idx: usize,
    inst_path: String,
}

/// One exposed pin occurrence that does not become a primitive [`FlatComp`] —
/// a subcircuit INSTANCE pin on its parent sheet, either pin of a tunnel port,
/// or an inlined `wiring.pin`. Kept with its UF node until union-find completes,
/// then resolved into a [`PinMapEntry`].
struct PendingPin {
    /// UF terminal node (all pins of a tunnel share one).
    node: u32,
    /// Instance path of the circuit holding the occurrence (`""` at root).
    instance: String,
    /// Circuit that defines the occurrence (the parent sheet for a
    /// subcircuit INSTANCE pin).
    circuit: String,
    /// Document-order index within `circuit.components`.
    comp_idx: usize,
    /// User-visible pin name (`local`/`net` for a tunnel, `pin` for a
    /// `wiring.pin`, the interface-pin name for a subcircuit INSTANCE pin).
    pin: String,
    /// Pin width, used only when this occurrence's net has no primitive pin.
    width: u32,
}

struct Expander<'a> {
    doc: &'a Document,
    circuit_by_name: BTreeMap<&'a str, usize>,
    uf: Uf,
    insts: Vec<InstBuild>,
    cap: usize,
    cap_hit: bool,
    errors: Vec<LoadError>,
    /// Per expansion: `(instance path, circuit name, wire-index → UF node)`.
    /// One record per circuit expansion (root included), so every wire in every
    /// instance can be mapped to its net for the UI (`NetMapEntry`, v1.4).
    inst_wire_nodes: Vec<(String, String, Vec<Option<u32>>)>,
    /// Per expansion, parallel to [`Expander::inst_wire_nodes`]: each wire's
    /// `name` (`None` when unlabelled), so [`Netlist::labelled`] can be built.
    inst_wire_names: Vec<Vec<Option<String>>>,
    /// Tunnel-port labels as *(instance-qualified label, UF node)*. The two
    /// pins of a port share one node, so the label resolves to the port's net.
    tunnel_labels: Vec<(String, u32)>,
    /// Subcircuit interface pins as *(unified node, instance path, crossing)*,
    /// resolved to nets after union-find completes (`Netlist::boundaries`).
    boundary_nodes: Vec<(u32, String, Boundary)>,
    /// (UF node, drawn length) per processed wire, for per-net transport
    /// delays (§4.3) — attributed to nets after union-find completes.
    wire_len_nodes: Vec<(u32, u32)>,
    /// One record per processed wire (all expansions), for the per-sink
    /// wire graph (F14).
    wire_recs: Vec<WireRec>,
    /// Exposed pins that do not survive as primitive instances (subcircuit
    /// INSTANCE pins, tunnel ports, inlined `wiring.pin` components), with
    /// their UF nodes, ready to become [`PinMapEntry`]s after union-find.
    pin_pending: Vec<PendingPin>,
}

/// One endpoint of a [`WireRec`].
#[derive(Debug, Clone, Copy)]
enum RecEnd {
    /// Unresolvable reference (lenient path; validation reports it).
    None,
    /// A pin's UF terminal node.
    Pin(u32),
    /// Junction onto `segment` of the wire with this record index
    /// (absolute within `Expander::wire_recs`).
    Join(usize, u32),
}

/// A processed wire's geometry for path-length computation.
#[derive(Debug, Clone)]
struct WireRec {
    /// Raw endpoints.
    a: RecEnd,
    /// Raw endpoints.
    b: RecEnd,
    /// Resolved terminals used for the union (as before), either end.
    resolved: Option<u32>,
    /// Per-segment drawn lengths in grid units (polyline Manhattan, or
    /// the endpoint-distance fallback as a single segment).
    segs: Vec<u32>,
}

impl WireRec {
    /// Total drawn length.
    fn len(&self) -> u32 {
        self.segs.iter().sum()
    }
}

impl<'a> Expander<'a> {
    fn new(doc: &'a Document, cap: usize) -> Self {
        let mut circuit_by_name = BTreeMap::new();
        for (i, c) in doc.circuits.iter().enumerate() {
            circuit_by_name.entry(c.name.as_str()).or_insert(i);
        }
        Expander {
            doc,
            circuit_by_name,
            uf: Uf::new(),
            insts: Vec::new(),
            cap,
            cap_hit: false,
            errors: Vec::new(),
            inst_wire_nodes: Vec::new(),
            inst_wire_names: Vec::new(),
            tunnel_labels: Vec::new(),
            boundary_nodes: Vec::new(),
            wire_len_nodes: Vec::new(),
            wire_recs: Vec::new(),
            pin_pending: Vec::new(),
        }
    }

    /// Expand one circuit into the current instance path; returns the
    /// expansion's pin terminals (pin-component name → UF node) for the
    /// parent to bridge onto instance pins.
    fn expand(
        &mut self,
        cidx: usize,
        path: &mut Vec<String>,
        is_root: bool,
    ) -> BTreeMap<String, u32> {
        let circuit = &self.doc.circuits[cidx];
        let comp_idx_by_id: BTreeMap<&str, usize> = circuit
            .components
            .iter()
            .enumerate()
            .map(|(i, c)| (c.id.as_str(), i))
            .collect();
        let mut local: BTreeMap<(usize, String), u32> = BTreeMap::new();
        let mut pin_terminals: BTreeMap<String, u32> = BTreeMap::new();

        for (idx, comp) in circuit.components.iter().enumerate() {
            if self.cap_hit {
                break;
            }
            if comp.type_ == "subcircuit" {
                let Some(target_name) = comp.attrs.get("circuit").and_then(|v| v.as_str()) else {
                    continue; // unvalidated input — validation reports this
                };
                let Some(&tidx) = self.circuit_by_name.get(target_name) else {
                    continue;
                };
                // Bridge node per interface pin (document order of the
                // target's pin components), with each pin's **crossing**.
                let target = &self.doc.circuits[tidx];
                let pins: Vec<(&str, Boundary, u32)> = target
                    .components
                    .iter()
                    .filter(|c| c.type_ == "wiring.pin" && !c.name.is_empty())
                    .map(|c| {
                        let out = c
                            .attrs
                            .get("isOutput")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let width = components::pin_sigs(&c.type_, &c.attrs)
                            .and_then(|sigs| sigs.first().map(|s| s.width))
                            .unwrap_or(1);
                        (
                            c.name.as_str(),
                            if out {
                                Boundary::Output
                            } else {
                                Boundary::Input
                            },
                            width,
                        )
                    })
                    .collect();
                let inst_path = if path.is_empty() {
                    comp.id.clone()
                } else {
                    format!("{}/{comp_id}", path.join("/"), comp_id = comp.id)
                };
                let mut bridge: BTreeMap<String, u32> = BTreeMap::new();
                for (pn, cross, width) in &pins {
                    let node = self.uf.node();
                    local.insert((idx, pn.to_string()), node);
                    bridge.insert(pn.to_string(), node);
                    self.boundary_nodes.push((node, inst_path.clone(), *cross));
                    // The parent-sheet INSTANCE occurrence is user-visible and
                    // needs its own pin preview, keyed by this component's
                    // document index on the CURRENT sheet (not the child
                    // instance path); it shares the bridge node with the child
                    // interface pin.
                    self.pin_pending.push(PendingPin {
                        node,
                        instance: path.join("/"),
                        circuit: circuit.name.clone(),
                        comp_idx: idx,
                        pin: pn.to_string(),
                        width: *width,
                    });
                }
                path.push(comp.id.clone());
                let child = self.expand(tidx, path, false);
                path.pop();
                for (pn, child_node) in child {
                    if let Some(&b) = bridge.get(&pn) {
                        self.uf.union(b, child_node);
                    }
                }
            } else {
                let Some(sigs) = components::pin_sigs(&comp.type_, &comp.attrs) else {
                    continue; // unknown type — validation reports this
                };
                // A tunnel port is a pure short: both pins map to one node and
                // the component never becomes a behavioral instance.
                if comp.type_ == "wiring.tunnel" {
                    let node = self.uf.node();
                    // Both user-visible names of the short are exposed as pins.
                    for sig in &sigs {
                        local.insert((idx, sig.name.clone()), node);
                        self.pin_pending.push(PendingPin {
                            node,
                            instance: path.join("/"),
                            circuit: circuit.name.clone(),
                            comp_idx: idx,
                            pin: sig.name.clone(),
                            width: sig.width,
                        });
                    }
                    let label = comp
                        .attrs
                        .get("label")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_uppercase();
                    if !label.is_empty() {
                        let qualified = if path.is_empty() {
                            label
                        } else {
                            format!("{}/{label}", path.join("/"))
                        };
                        self.tunnel_labels.push((qualified, node));
                    }
                    continue;
                }
                // Pin components dissolve when inlined (they are pure
                // connectivity bridges); at the root they stay primitive
                // (they are the design's external I/O).
                if comp.type_ == "wiring.pin" && !is_root {
                    let node = self.uf.node();
                    local.insert((idx, "pin".to_string()), node);
                    if !comp.name.is_empty() {
                        pin_terminals.insert(comp.name.clone(), node);
                    }
                    // The pin's body dissolves into the interface, but the
                    // component is still visible on its defining circuit sheet
                    // (as a specific instance), so its one pin gets a preview.
                    self.pin_pending.push(PendingPin {
                        node,
                        instance: path.join("/"),
                        circuit: circuit.name.clone(),
                        comp_idx: idx,
                        pin: "pin".to_string(),
                        width: sigs.first().map(|s| s.width).unwrap_or(1),
                    });
                    continue;
                }
                if self.insts.len() >= self.cap {
                    self.cap_hit = true;
                    self.errors.push(LoadError {
                        kind: LoadErrorKind::Other,
                        message: format!(
                            "post-flatten instance count exceeds the cap of {} (DESIGN.md §11)",
                            self.cap
                        ),
                        circuit: circuit.name.clone(),
                        comp_id: Some(CompId(idx as u32)),
                        wire_idx: None,
                    });
                    break;
                }
                let mut nodes = Vec::with_capacity(sigs.len());
                for sig in &sigs {
                    let node = self.uf.node();
                    local.insert((idx, sig.name.clone()), node);
                    nodes.push(node);
                }
                if comp.type_ == "wiring.pin" && !comp.name.is_empty() {
                    pin_terminals.insert(comp.name.clone(), nodes[0]);
                }
                self.insts.push(InstBuild {
                    type_: comp.type_.clone(),
                    name: if comp.name.is_empty() {
                        None
                    } else {
                        Some(comp.name.clone())
                    },
                    attrs: comp.attrs.clone(),
                    sigs,
                    pin_nodes: nodes,
                    def_circuit: circuit.name.clone(),
                    def_id: comp.id.clone(),
                    def_idx: idx,
                    inst_path: path.join("/"),
                });
            }
        }

        // Every wire is an electrical node in its own right (DESIGN.md §5.1).
        // Create all wire nodes before resolving endpoints, because a join may
        // reference a wire that has no pins of its own — e.g. a free-floating
        // trunk that two supply leads branch onto. Resolving a join to "a pin
        // reachable from the parent" lost exactly that case, so VCC joined to
        // GND through a pinless wire stayed two nets.
        let wire_nodes: Vec<u32> = (0..circuit.wires.len()).map(|_| self.uf.node()).collect();
        // This circuit's own wire → UF-node vector (circuit-relative indices),
        // recorded for `net_map` so the UI can resolve values even when the
        // sheet is a subcircuit opened as a specific instance (contract v1.4).
        let mut local_wire_nodes: Vec<Option<u32>> = Vec::with_capacity(circuit.wires.len());
        let mut local_wire_names: Vec<Option<String>> = Vec::with_capacity(circuit.wires.len());
        for (wire_idx, wire) in circuit.wires.iter().enumerate() {
            let rec_base = self.wire_recs.len();
            let node = wire_nodes[wire_idx];
            let na = endpoint_node(&comp_idx_by_id, &local, &wire_nodes, &wire.a);
            let nb = endpoint_node(&comp_idx_by_id, &local, &wire_nodes, &wire.b);
            if let Some(a) = na {
                self.uf.union(node, a);
            }
            if let Some(b) = nb {
                self.uf.union(node, b);
            }
            let segs = wire_segments(circuit, &comp_idx_by_id, wire);
            let len: u32 = segs.iter().sum();
            self.wire_recs.push(WireRec {
                a: endpoint_raw(&comp_idx_by_id, &local, &wire.a, rec_base),
                b: endpoint_raw(&comp_idx_by_id, &local, &wire.b, rec_base),
                resolved: Some(node),
                segs,
            });
            if len > 0 {
                self.wire_len_nodes.push((node, len));
            }
            local_wire_nodes.push(Some(node));
            local_wire_names.push(match &wire.name {
                Some(n) if !n.is_empty() => Some(n.clone()),
                _ => None,
            });
        }
        self.inst_wire_nodes
            .push((path.join("/"), circuit.name.clone(), local_wire_nodes));
        self.inst_wire_names.push(local_wire_names);

        pin_terminals
    }
}

/// Per-segment drawn lengths of a wire in grid units (polyline Manhattan
/// per consecutive `points` pair; a single fallback segment when `points`
/// is empty, per the Manhattan endpoint-distance rule — see
/// docs/delay-table.md).
///
/// Fractional (sub-grid) coordinates — component pins may sit on
/// half/finer positions — are quantized to whole grid units here: the
/// transport delay is a documented approximation ("≈ 1 ns per N grid
/// units") and all engine timing math is integer-ns throughout.
fn wire_segments(
    circuit: &Circuit,
    by_id: &BTreeMap<&str, usize>,
    wire: &crate::format::Wire,
) -> Vec<u32> {
    if wire.points.len() >= 2 {
        return wire
            .points
            .windows(2)
            .map(|w| {
                let manhattan = (w[1][0] - w[0][0]).abs() + (w[1][1] - w[0][1]).abs();
                manhattan.round() as u32
            })
            .collect();
    }
    let pos = |ep: &Endpoint| -> Option<[i32; 2]> {
        let p = ep.as_pin()?;
        let idx = *by_id.get(p.0)?;
        Some(circuit.components[idx].pos)
    };
    let len = match (pos(&wire.a), pos(&wire.b)) {
        (Some(a), Some(b)) => a[0].abs_diff(b[0]) + a[1].abs_diff(b[1]),
        _ => 0,
    };
    vec![len]
}

/// Raw endpoint extraction for the wire graph (joins kept as references,
/// unlike [`endpoint_node`] which resolves them to a terminal).
fn endpoint_raw(
    by_id: &BTreeMap<&str, usize>,
    local: &BTreeMap<(usize, String), u32>,
    ep: &Endpoint,
    rec_base: usize,
) -> RecEnd {
    match ep {
        Endpoint::Pin(p) => by_id
            .get(p.comp.as_str())
            .and_then(|&i| local.get(&(i, p.pin.clone())))
            .map(|&n| RecEnd::Pin(n))
            .unwrap_or(RecEnd::None),
        Endpoint::Join(j) => RecEnd::Join(rec_base + j.join.wire as usize, j.join.segment),
        // A free end is electrically open: no node, no edge.
        Endpoint::Free(_) => RecEnd::None,
    }
}

/// Resolve a wire endpoint to a UF node (defensive: `None` when the
/// reference doesn't resolve — validation reports those cases). A join names
/// the parent wire's node directly, even when that parent has no pin; every
/// wire exists in the union-find on its own.
fn endpoint_node(
    by_id: &BTreeMap<&str, usize>,
    local: &BTreeMap<(usize, String), u32>,
    wire_nodes: &[u32],
    ep: &Endpoint,
) -> Option<u32> {
    match ep {
        Endpoint::Pin(p) => {
            let idx = *by_id.get(p.comp.as_str())?;
            local.get(&(idx, p.pin.clone())).copied()
        }
        Endpoint::Join(j) => wire_nodes.get(j.join.wire as usize).copied(),
        // A free end connects to nothing.
        Endpoint::Free(_) => None,
    }
}

/// Per-net wire graphs: driver→sink shortest-path lengths through the
/// drawn geometry (contract v1.1, F14 — per-path wire delays).
///
/// Nodes are pin UF-terminals plus synthesized junction nodes; edges are
/// wire (sub-)segments weighted by drawn length. A junction onto segment
/// `s` of a target wire attaches at the segment's MIDPOINT (uniform
/// assumption — the format does not record an intra-segment position;
/// documented in docs/delay-table.md).
struct WireGraphs<'a> {
    uf: &'a mut Uf,
    recs: &'a [WireRec],
    net_of_root: &'a BTreeMap<u32, NetId>,
}

impl WireGraphs<'_> {
    fn compute(&mut self, nets: &mut [Net], comps: &[FlatComp], terminal_of: &[Vec<u32>]) {
        let n_uf = self.uf.parent.len() as u32;
        let n_recs = self.recs.len();

        // -- Junction nodes + split points per target wire ----------------
        let mut join_node: Vec<[Option<u32>; 2]> = vec![[None; 2]; n_recs];
        let mut splits: Vec<Vec<(u32, u32)>> = vec![Vec::new(); n_recs];
        let mut next = n_uf;
        for (i, rec) in self.recs.iter().enumerate() {
            for (end, ep) in [rec.a, rec.b].into_iter().enumerate() {
                if let RecEnd::Join(target, seg) = ep {
                    let jn = next;
                    next += 1;
                    join_node[i][end] = Some(jn);
                    if target < n_recs {
                        let trec = &self.recs[target];
                        let mut d = 0u32;
                        for (si, s) in trec.segs.iter().enumerate() {
                            if si == seg as usize {
                                d += s / 2; // segment midpoint (module docs)
                                break;
                            }
                            d += s;
                        }
                        splits[target].push((d.min(trec.len()), jn));
                    }
                }
            }
        }
        for s in &mut splits {
            s.sort_unstable();
        }

        // -- Edges per rec (split chains), attributed to a net class ------
        // (u, v, weight, net).
        let mut per_net: Vec<Vec<(u32, u32, u32)>> = vec![Vec::new(); nets.len()];
        let end_node = |i: usize, end: usize| -> Option<u32> {
            match if end == 0 {
                self.recs[i].a
            } else {
                self.recs[i].b
            } {
                RecEnd::None => None,
                RecEnd::Pin(t) => Some(t),
                RecEnd::Join(..) => join_node[i][end],
            }
        };
        for (i, rec) in self.recs.iter().enumerate() {
            let Some(resolved) = rec.resolved else {
                continue;
            };
            let class = self.uf.find(resolved);
            let Some(&net) = self.net_of_root.get(&class) else {
                continue;
            };
            let (ea, eb) = (end_node(i, 0), end_node(i, 1));
            let len = rec.len();
            if splits[i].is_empty() {
                if let (Some(a), Some(b)) = (ea, eb) {
                    per_net[net.idx()].push((a, b, len));
                }
                continue;
            }
            // Chain: a-end → splits (sorted by distance) → b-end.
            let mut prev_node = ea;
            let mut prev_d = 0u32;
            let mut chain: Vec<(Option<u32>, u32)> =
                splits[i].iter().map(|&(d, jn)| (Some(jn), d)).collect();
            chain.push((eb, len));
            for (node, d) in chain {
                if let (Some(u), Some(v)) = (prev_node, node) {
                    per_net[net.idx()].push((u, v, d.saturating_sub(prev_d)));
                }
                prev_node = node;
                prev_d = d;
            }
        }

        // -- Per net: adjacency + Dijkstra from each driver ---------------
        let terminal = |comps: &[FlatComp], c: CompId, pin: &str| -> Option<u32> {
            let slot = comps[c.idx()].pins.iter().position(|p| p.pin == pin)?;
            terminal_of.get(c.idx()).and_then(|t| t.get(slot)).copied()
        };
        for net in nets.iter_mut() {
            let mut adj: BTreeMap<u32, Vec<(u32, u32)>> = BTreeMap::new();
            for &(u, v, w) in &per_net[net.id.idx()] {
                adj.entry(u).or_default().push((v, w));
                adj.entry(v).or_default().push((u, w));
            }
            let sinks: Vec<Option<u32>> = net
                .sinks
                .iter()
                .map(|(c, p)| terminal(comps, *c, p))
                .collect();
            let mut min_per_sink = vec![u32::MAX; sinks.len()];
            let mut by_driver = Vec::with_capacity(net.drivers.len());
            for (didx, (dc, dp)) in net.drivers.iter().enumerate() {
                let Some(dt) = terminal(comps, *dc, dp) else {
                    continue;
                };
                let dist = dijkstra(&adj, dt);
                let mut per_sink = Vec::with_capacity(sinks.len());
                for (si, st) in sinks.iter().enumerate() {
                    let d = st.and_then(|st| dist.get(&st)).copied();
                    if let Some(d) = d {
                        min_per_sink[si] = min_per_sink[si].min(d);
                        per_sink.push(d);
                    } else {
                        per_sink.push(u32::MAX);
                    }
                }
                by_driver.push((didx as u32, per_sink));
            }
            let fallback = net.wire_len;
            net.sink_wire_units = min_per_sink
                .iter()
                .map(|&d| if d == u32::MAX { fallback } else { d })
                .collect();
            net.sink_wire_by_driver = by_driver
                .into_iter()
                .map(|(didx, ds)| {
                    (
                        didx,
                        ds.into_iter()
                            .map(|d| if d == u32::MAX { fallback } else { d })
                            .collect(),
                    )
                })
                .collect();
        }
    }
}

/// Dijkstra shortest paths from `src` over a small weighted graph
/// (adjacency lists). Deterministic: integer weights, `BTreeMap` storage.
fn dijkstra(adj: &BTreeMap<u32, Vec<(u32, u32)>>, src: u32) -> BTreeMap<u32, u32> {
    use std::cmp::Reverse;
    let mut dist = BTreeMap::from([(src, 0u32)]);
    let mut heap = std::collections::BinaryHeap::new();
    heap.push(Reverse((0u32, src)));
    while let Some(Reverse((d, u))) = heap.pop() {
        if dist.get(&u).is_some_and(|&best| d > best) {
            continue;
        }
        if let Some(edges) = adj.get(&u) {
            for &(v, w) in edges {
                let nd = d.saturating_add(w);
                if dist.get(&v).is_none_or(|&best| nd < best) {
                    dist.insert(v, nd);
                    heap.push(Reverse((nd, v)));
                }
            }
        }
    }
    dist
}

/// A junction electrically connects to the joined wire's net: resolve to
/// any reachable pin-endpoint node (all endpoints of a wire end up in one
/// class, so any member node represents it). Iterative — pathological join
/// chains can't overflow the stack (§11).
#[cfg(test)]
mod tests {
    /// A subcircuit interface pin crosses **one way** (`Boundary`): an inner part
    /// cannot drive the outer net it is bridged to, and an outer part cannot drive the
    /// inner one. Flattening unions the two sides, so the direction has to be carried
    /// explicitly or the inner part silently becomes a second driver of the outer net —
    /// which is what put `X` on a real design's instruction bus (docs/bugs.md Round 16).
    #[test]
    fn a_subcircuit_boundary_crosses_one_way() {
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [
              { "name": "main", "components": [
                {"id":"r","type":"mem.register","pos":[0,0],"name":"R"},
                {"id":"sub","type":"subcircuit","pos":[0,0],"attrs":{"circuit":"inner"}}
            ], "wires": [
                {"a":{"comp":"r","pin":"q"},"b":{"comp":"sub","pin":"In"}}
            ]},
              { "name": "inner", "components": [
                {"id":"i","type":"wiring.pin","pos":[0,0],"name":"In","attrs":{"bitsize":1}},
                {"id":"g","type":"gate.not","pos":[0,0]}
            ], "wires": [
                {"a":{"comp":"i","pin":"pin"},"b":{"comp":"g","pin":"in"}}
            ]}
            ]
        }"##;
        let nl = build_json(json).unwrap();
        assert_eq!(nl.boundaries.len(), 1, "one interface pin crossed");
        let (net, inst, cross) = &nl.boundaries[0];
        assert_eq!(
            *cross,
            Boundary::Input,
            "no isOutput attr means an input pin"
        );
        assert_eq!(inst, "sub");
        // The inner gate is hidden from a reader outside the instance …
        assert!(!nl.driver_visible(*net, "sub", ""));
        // … and visible from a reader inside it, which also sees the outer register.
        assert!(nl.driver_visible(*net, "sub", "sub"));
        assert!(nl.driver_visible(*net, "", "sub"));
        // Nothing else is hidden, and a net with no boundary is never filtered.
        assert!(nl.driver_visible(*net, "", ""));

        // A net carrying **both** an input and an output pin of one instance is bridged
        // both ways (`Subcircuit.init` pushes the inner value out, `valueChanged` pushes
        // the outer value in), so nothing is hidden across it. Treating the two
        // directions independently is what flipped 27 designs to fail (Round 17).
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [
              { "name": "main", "components": [
                {"id":"r","type":"mem.register","pos":[0,0],"name":"R"},
                {"id":"sub","type":"subcircuit","pos":[0,0],"attrs":{"circuit":"inner"}}
            ], "wires": [
                {"a":{"comp":"r","pin":"q"},"b":{"comp":"sub","pin":"In"}},
                {"a":{"comp":"sub","pin":"Out"},"b":{"comp":"sub","pin":"In"}}
            ]},
              { "name": "inner", "components": [
                {"id":"i","type":"wiring.pin","pos":[0,0],"name":"In","attrs":{"bitsize":1}},
                {"id":"o","type":"wiring.pin","pos":[0,0],"name":"Out",
                 "attrs":{"bitsize":1,"isOutput":true}},
                {"id":"g","type":"gate.not","pos":[0,0]}
            ], "wires": [
                {"a":{"comp":"i","pin":"pin"},"b":{"comp":"g","pin":"in"}},
                {"a":{"comp":"o","pin":"pin"},"b":{"comp":"g","pin":"in"}}
            ]}
            ]
        }"##;
        let nl = build_json(json).unwrap();
        let (net, _, _) = nl.boundaries[0];
        for (d, r) in [("", ""), ("", "sub"), ("sub", ""), ("sub", "sub")] {
            assert!(
                nl.driver_visible(net, d, r),
                "a net bridged both ways hides nothing: driver {d:?} reader {r:?}"
            );
        }
    }

    /// Tunnel labels must be resolvable to the net they landed on — that is the
    /// *only* handle on a bus. A label is not a merging rule (docs/format-v2.md
    /// §9), so one net can carry two labels and two nets can share one: the lookup
    /// must dedupe the first and keep both of the second.
    #[test]
    fn labelled_wires_resolve_to_their_net() {
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [{ "name": "main", "components": [
                {"id":"r1","type":"mem.register","pos":[0,0],"name":"Instr"},
                {"id":"n1","type":"gate.not","pos":[0,0]},
                {"id":"r2","type":"mem.register","pos":[0,0],"name":"Other"},
                {"id":"n2","type":"gate.not","pos":[0,0]}
            ], "wires": [
                {"a":{"comp":"r1","pin":"q"},"b":{"comp":"n1","pin":"in"},"name":"Instr-FBUF"},
                {"a":{"comp":"r1","pin":"q"},"b":{"comp":"n1","pin":"in"},"name":"Opcode"},
                {"a":{"comp":"r2","pin":"q"},"b":{"comp":"n2","pin":"in"},"name":"Instr-FBUF"}
            ]}]
        }"##;
        let nl = build_json(json).unwrap();
        let by = |name: &str| {
            nl.net_ids_of_label(name)
                .into_iter()
                .map(|n| n.idx())
                .collect::<Vec<_>>()
        };
        // Two wires on one net carry two names; both resolve, once each.
        // The isolated second Instr-FBUF net is disambiguated during v13
        // migration, so it is INSTR-FBUF0 rather than a second INSTR-FBUF.
        let bus = by("OPCODE");
        assert_eq!(bus.len(), 1, "one net carries OPCODE: {:?}", bus);
        assert_eq!(by("INSTR-FBUF").len(), 1);
        assert_eq!(by("INSTR-FBUF0").len(), 1);
        assert!(
            by("INSTR-FBUF").contains(&bus[0]),
            "r1.q's net carries both names"
        );
        let mut names = nl.labels_of_net(crate::api::NetId(bus[0] as u32));
        names.sort_unstable();
        assert_eq!(names, vec!["INSTR-FBUF", "OPCODE"]);
        assert!(by("no-such-wire").is_empty());
    }

    /// Every pin — including one no wire touches — is on a net, so the UI can
    /// preview an open output without copper.
    #[test]
    fn pin_map_covers_open_pins() {
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [{ "name": "main", "components": [
                {"id":"c","type":"wiring.constant","pos":[0,0]},
                {"id":"cmp","type":"arith.comparator","pos":[10,0]}
            ], "wires": []}]
        }"##;
        let nl = build_json(json).unwrap();
        assert_eq!(nl.pin_map.len(), 6, "constant out + comparator's five pins");
        let cmp_out = nl
            .pin_map
            .iter()
            .find(|p| p.comp_id.idx() == 1 && p.pin == "gt")
            .expect("open comparator output is mapped");
        assert!(cmp_out.net.idx() < nl.nets.len());
        assert_eq!(cmp_out.instance, "");
        assert_eq!(cmp_out.circuit, "main");
    }

    /// `pin_map` is the frontend's per-instance preview key, so it must cover
    /// every exposed occurrence, not just primitive instances: a parent-sheet
    /// subcircuit INSTANCE pin (even with no parent wire), both names of a
    /// tunnel port, and the inlined `wiring.pin` components inside a child. Nets
    /// resolve in every case, including occurrences that have no primitive pin.
    #[test]
    fn pin_map_covers_subcircuit_tunnel_and_inlined_pins() {
        let json = header_v13(
            r#"{"name":"leaf","components":[
                {"id":"i","type":"wiring.pin","pos":[0,0],"name":"In","attrs":{"bitsize":1}},
                {"id":"o","type":"wiring.pin","pos":[8,0],"name":"Out",
                 "attrs":{"bitsize":1,"isOutput":true}},
                {"id":"loose","type":"wiring.pin","pos":[0,4],"name":"Loose",
                 "attrs":{"bitsize":1}},
                {"id":"n","type":"gate.not","pos":[4,0]}
            ],"wires":[
                {"a":{"comp":"i","pin":"pin"},"b":{"comp":"n","pin":"in"}},
                {"a":{"comp":"n","pin":"out"},"b":{"comp":"o","pin":"pin"}}
            ]},
            {"name":"main","components":[
                {"id":"src","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"u","type":"subcircuit","pos":[4,0],"attrs":{"circuit":"leaf"}},
                {"id":"open","type":"gate.not","pos":[4,4]},
                {"id":"t1","type":"wiring.tunnel","pos":[8,0],
                 "attrs":{"label":"BUS","bitsize":1}},
                {"id":"t2","type":"wiring.tunnel","pos":[8,4],
                 "attrs":{"label":"BUS","bitsize":1}}
            ],"wires":[
                {"a":{"comp":"src","pin":"out"},"b":{"comp":"u","pin":"In"}},
                {"a":{"comp":"u","pin":"Out"},"b":{"comp":"t1","pin":"local"}},
                {"a":{"comp":"t2","pin":"local"},"b":{"comp":"open","pin":"in"}}
            ]}"#,
        );
        let doc = crate::format::load_document(json.as_bytes()).unwrap();
        let nl = build(&doc).unwrap();

        // Primitive pins: src.out, leaf's gate (in/out), and the open root gate
        // (in/out). Dissolved occurrences: u's three interface pins, leaf's three
        // inlined pins, and two pins on each of two tunnels.
        assert_eq!(nl.pin_map.len(), 5 + 3 + 3 + 4);
        let entry = |instance: &str, circuit: &str, comp_idx: usize, pin: &str| {
            nl.pin_map
                .iter()
                .find(|e| {
                    e.instance == instance
                        && e.circuit == circuit
                        && e.comp_id.idx() == comp_idx
                        && e.pin == pin
                })
                .unwrap_or_else(|| {
                    panic!("missing pin_map entry ({instance:?}, {circuit:?}, {comp_idx}, {pin:?})")
                })
        };

        // A fully open subcircuit INSTANCE pin has a real, floating net, shared
        // with the child interface pin it bridges to. The INSTANCE lives on the
        // root sheet, so its preview is keyed by `instance == ""`.
        let u_loose = entry("", "main", 1, "Loose").net;
        let leaf_loose = entry("u", "leaf", 2, "pin").net;
        assert_eq!(u_loose, leaf_loose);
        assert!(u_loose.idx() < nl.nets.len());
        assert!(nl.nets[u_loose.idx()].floating);
        assert!(nl.nets[u_loose.idx()].drivers.is_empty());
        assert!(nl.nets[u_loose.idx()].sinks.is_empty());

        // Wired subcircuit pins resolve through the bridge to the parent net.
        let src_out = entry("", "main", 0, "out").net;
        let u_in = entry("", "main", 1, "In").net;
        let leaf_in = entry("u", "leaf", 0, "pin").net;
        assert_eq!(u_in, src_out);
        assert_eq!(leaf_in, u_in);

        let u_out = entry("", "main", 1, "Out").net;
        let leaf_out = entry("u", "leaf", 1, "pin").net;
        let t1_local = entry("", "main", 3, "local").net;
        let t1_net = entry("", "main", 3, "net").net;
        assert_eq!(u_out, leaf_out);
        assert_eq!(u_out, t1_local);
        assert_eq!(t1_local, t1_net, "both tunnel names are the same short");

        // The sibling tunnel and the open primitive output still map to nets.
        let t2_local = entry("", "main", 4, "local").net;
        let t2_net = entry("", "main", 4, "net").net;
        let open_in = entry("", "main", 2, "in").net;
        assert_eq!(t2_local, t2_net);
        assert_eq!(t2_local, open_in);
        let open_out = entry("", "main", 2, "out").net;
        assert!(open_out.idx() < nl.nets.len());
        assert_eq!(
            nl.nets[open_out.idx()].drivers.len(),
            1,
            "the open output drives its own net"
        );
        assert!(nl.pin_map.iter().all(|e| e.net.idx() < nl.nets.len()));

        // Every key is unique, and a second build is identical.
        let keys: BTreeSet<(String, String, CompId, String)> = nl
            .pin_map
            .iter()
            .map(|e| {
                (
                    e.instance.clone(),
                    e.circuit.clone(),
                    e.comp_id,
                    e.pin.clone(),
                )
            })
            .collect();
        assert_eq!(keys.len(), nl.pin_map.len(), "no duplicate pin_map entries");
        let again = build(&doc).unwrap();
        assert_eq!(nl.pin_map, again.pin_map, "pin_map is deterministic");
    }

    /// A junction belongs to the PARENT WIRE's node, not merely to a pin that
    /// happens to be reachable through it. Two supply leads branching onto an
    /// otherwise pinless trunk are one net (and therefore a short).
    #[test]
    fn joins_through_a_pinless_trunk_still_merge_the_net() {
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [{ "name": "main", "components": [
                {"id":"v","type":"wiring.power","pos":[0,0]},
                {"id":"g","type":"wiring.ground","pos":[20,0]}
            ], "wires": [
                {"a":{"free":[0,0]},"b":{"free":[10,0]},"points":[[0,0],[10,0]]},
                {"a":{"comp":"v","pin":"out"},"b":{"join":{"wire":0,"segment":0}},
                 "points":[[0,0],[0,0]]},
                {"a":{"join":{"wire":0,"segment":0}},"b":{"comp":"g","pin":"out"},
                 "points":[[10,0],[10,0]]}
            ]}]
        }"##;
        let nl = build_json(json).unwrap();
        let short = nl
            .nets
            .iter()
            .find(|n| n.drivers.len() == 2)
            .expect("VCC and GND land on one net");
        assert_eq!(short.drivers.len(), 2);
        assert!(short.drivers.iter().any(|(_, p)| p == "out"));
    }

    #[test]
    fn wire_length_accumulates_per_net() {
        // One 200-unit wire (polyline) + one 30-unit wire (endpoint
        // distance, no drawn points) on the same net → 230.
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [{ "name": "main", "components": [
                {"id":"src","type":"wiring.pin","pos":[0,0],"name":"a"},
                {"id":"m","type":"wiring.pin","pos":[10,0],"name":"b","attrs":{"isOutput":true}},
                {"id":"p","type":"wiring.probe","pos":[40,0]}
            ], "wires": [
                {"a":{"comp":"src","pin":"pin"},"b":{"comp":"m","pin":"pin"},
                 "points":[[0,0],[100,0],[100,100]]},
                {"a":{"comp":"m","pin":"pin"},"b":{"comp":"p","pin":"in"}}
            ]}]
        }"##;
        let nl = build_json(json).unwrap();
        assert_eq!(nl.nets.len(), 1);
        assert_eq!(nl.nets[0].wire_len, 200 + 30);
        // No drawn points and no resolvable geometry → 0.
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [{ "name": "main", "components": [
                {"id":"src","type":"wiring.pin","pos":[0,0],"name":"a"},
                {"id":"p","type":"wiring.probe","pos":[0,0]}
            ], "wires": [
                {"a":{"comp":"src","pin":"pin"},"b":{"comp":"p","pin":"in"},"points":[[0,0]]}
            ]}]
        }"##;
        let nl = build_json(json).unwrap();
        assert_eq!(nl.nets[0].wire_len, 0);
    }

    #[test]
    fn fractional_wire_geometry_quantizes_to_whole_units() {
        // Half-grid points: [0,0]→[5,0] = 5 exactly; [5,0]→[5,1.5] = 1.5
        // quantized to 2 (transport delay is integer-ns approximate).
        let json = r##"{
            "format": "circuitsim-plus-plus", "version": 3, "name": "t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits": [{ "name": "main", "components": [
                {"id":"src","type":"wiring.pin","pos":[0,0],"name":"a"},
                {"id":"p","type":"wiring.probe","pos":[10,0]}
            ], "wires": [
                {"a":{"comp":"src","pin":"pin"},"b":{"comp":"p","pin":"in"},
                 "points":[[0,0],[5,0],[5,1.5]]}
            ]}]
        }"##;
        let nl = build_json(json).unwrap();
        assert_eq!(nl.nets[0].wire_len, 5 + 2);
    }

    use super::*;
    use std::collections::BTreeSet;

    fn build_json(json: &str) -> Result<Netlist, Vec<LoadError>> {
        let doc = crate::format::load_document(json.as_bytes()).expect("test doc must validate");
        build(&doc)
    }

    fn header(circuits: &str) -> String {
        format!(
            r#"{{"format":"circuitsim-plus-plus","version":3,"name":"t",
                "settings":{{"clockHz":1,"delayTable":"mips-r2000-2um-v1"}},
                "circuits":[{circuits}]}}"#
        )
    }

    /// Current-format header, for components (tunnels) that a v3 fixture would
    /// otherwise have to migrate into.
    fn header_v13(circuits: &str) -> String {
        format!(
            r#"{{"format":"circuitsim-plus-plus","version":13,"name":"t",
                "settings":{{"clockHz":1,"delayTable":"mips-r2000-2um-v1"}},
                "circuits":[{circuits}]}}"#
        )
    }

    /// Net membership as comparable pin-location strings ("c0.out").
    fn net_pins(net: &Net) -> BTreeSet<String> {
        net.drivers
            .iter()
            .chain(net.sinks.iter())
            .map(|(c, p)| format!("c{}.{p}", c.0))
            .collect()
    }

    #[test]
    fn flat_basic_driver_sink_accounting() {
        let json = header(
            r#"{"name":"main","components":[
                {"id":"c0","type":"wiring.clock","pos":[0,0]},
                {"id":"c1","type":"mem.register","pos":[5,0],"name":"pc","attrs":{"bitsize":32}},
                {"id":"c2","type":"wiring.probe","pos":[10,0],"name":"out","attrs":{"bitsize":32}}
            ],"wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"clk"}},
                {"a":{"comp":"c1","pin":"q"},"b":{"comp":"c2","pin":"in"}}
            ]}"#,
        );
        let nl = build_json(&json).unwrap();
        // 4, not 3: the v5 → v6 migration adds the constant that drives the register's
        // otherwise-unwired `rst` (the engine no longer reads a floating reset as
        // deasserted, so the file has to say so).
        assert_eq!(nl.comps.len(), 4);
        // clk net + q→probe net + a singleton net per unwired register pin (d, en) + the
        // rst net the migration's constant drives.
        assert_eq!(nl.nets.len(), 5);

        let clk_net = &nl.nets[nl.comps[0].pins[0].net.idx()];
        assert_eq!(clk_net.width, 1);
        assert!(!clk_net.floating);
        assert_eq!(clk_net.drivers, vec![(CompId(0), "out".to_string())]);
        assert_eq!(clk_net.sinks, vec![(CompId(1), "clk".to_string())]);

        let q_net = &nl.nets[nl.comps[1]
            .pins
            .iter()
            .find(|p| p.pin == "q")
            .unwrap()
            .net
            .idx()];
        assert_eq!(q_net.width, 32);
        assert_eq!(q_net.sinks, vec![(CompId(2), "in".to_string())]);

        // Register D input is unwired: its net exists and floats (a fact,
        // not an error — §4.1 runtime halt handles consumption).
        let d_net = &nl.nets[nl.comps[1]
            .pins
            .iter()
            .find(|p| p.pin == "d")
            .unwrap()
            .net
            .idx()];
        assert!(d_net.floating);
        assert!(d_net.drivers.is_empty());
    }

    #[test]
    fn fan_out_is_one_net() {
        let json = header(
            r#"{"name":"main","components":[
                {"id":"c0","type":"wiring.clock","pos":[0,0]},
                {"id":"c1","type":"mem.register","pos":[5,0]},
                {"id":"c2","type":"mem.register","pos":[5,2]},
                {"id":"c3","type":"mem.register","pos":[5,4]}
            ],"wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"clk"}},
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c2","pin":"clk"}},
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c3","pin":"clk"}}
            ]}"#,
        );
        let nl = build_json(&json).unwrap();
        // 1 shared clk net + d/en/q per register + **one** rst net the migration's constant
        // drives for all three (a register's `rst` is no longer allowed to float, v6).
        assert_eq!(nl.nets.len(), 1 + 3 * 3 + 1);
        let clk_net = &nl.nets[nl.comps[0].pins[0].net.idx()];
        assert_eq!(clk_net.sinks.len(), 3);
        assert_eq!(clk_net.drivers.len(), 1);
    }

    #[test]
    fn join_chains_are_order_independent() {
        let wires = |order: &str| {
            format!(
                r#"{{"name":"main","components":[
                    {{"id":"c0","type":"wiring.pin","pos":[0,0],"name":"src"}},
                    {{"id":"c1","type":"wiring.probe","pos":[5,0],"name":"p0"}},
                    {{"id":"c2","type":"wiring.probe","pos":[5,2],"name":"p1"}},
                    {{"id":"c3","type":"wiring.probe","pos":[5,4],"name":"p2"}}
                ],"wires":{order}}}"#
            )
        };
        let fwd = r#"[
            {"a":{"comp":"c0","pin":"pin"},"b":{"comp":"c1","pin":"in"}},
            {"a":{"comp":"c2","pin":"in"},"b":{"join":{"wire":0,"segment":0}}},
            {"a":{"comp":"c3","pin":"in"},"b":{"join":{"wire":1,"segment":0}}}
        ]"#;
        let rev = r#"[
            {"a":{"comp":"c3","pin":"in"},"b":{"join":{"wire":2,"segment":0}}},
            {"a":{"comp":"c0","pin":"pin"},"b":{"comp":"c1","pin":"in"}},
            {"a":{"comp":"c2","pin":"in"},"b":{"join":{"wire":1,"segment":0}}}
        ]"#;
        let a = build_json(&header(&wires(fwd))).unwrap();
        let b = build_json(&header(&wires(rev))).unwrap();
        let memberships_a: BTreeSet<BTreeSet<String>> = a.nets.iter().map(net_pins).collect();
        let memberships_b: BTreeSet<BTreeSet<String>> = b.nets.iter().map(net_pins).collect();
        assert_eq!(memberships_a, memberships_b);
        // All four pins on one net.
        assert!(memberships_a
            .iter()
            .any(|m| m.len() == 4 && m.contains("c0.pin") && m.contains("c3.in")));
    }

    #[test]
    fn nested_subcircuits_three_deep() {
        let circuits = r#"
            {"name":"c","components":[
                {"id":"c0","type":"wiring.pin","pos":[0,0],"name":"x"},
                {"id":"c1","type":"wiring.pin","pos":[4,0],"name":"y","attrs":{"isOutput":true}},
                {"id":"c2","type":"gate.buffer","pos":[2,0]}
            ],"wires":[
                {"a":{"comp":"c0","pin":"pin"},"b":{"comp":"c2","pin":"in"}},
                {"a":{"comp":"c2","pin":"out"},"b":{"comp":"c1","pin":"pin"}}
            ]},
            {"name":"b","components":[
                {"id":"c0","type":"wiring.pin","pos":[0,0],"name":"i"},
                {"id":"c1","type":"wiring.pin","pos":[8,0],"name":"o","attrs":{"isOutput":true}},
                {"id":"c2","type":"subcircuit","pos":[3,0],"attrs":{"circuit":"c"}}
            ],"wires":[
                {"a":{"comp":"c0","pin":"pin"},"b":{"comp":"c2","pin":"x"}},
                {"a":{"comp":"c2","pin":"y"},"b":{"comp":"c1","pin":"pin"}}
            ]},
            {"name":"a","components":[
                {"id":"c0","type":"wiring.pin","pos":[0,0],"name":"i"},
                {"id":"c1","type":"wiring.pin","pos":[8,0],"name":"o","attrs":{"isOutput":true}},
                {"id":"c2","type":"subcircuit","pos":[3,0],"attrs":{"circuit":"b"}}
            ],"wires":[
                {"a":{"comp":"c0","pin":"pin"},"b":{"comp":"c2","pin":"i"}},
                {"a":{"comp":"c2","pin":"o"},"b":{"comp":"c1","pin":"pin"}}
            ]},
            {"name":"main","components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"subcircuit","pos":[3,0],"attrs":{"circuit":"a"}},
                {"id":"c2","type":"wiring.probe","pos":[8,0],"name":"seen"}
            ],"wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"i"}},
                {"a":{"comp":"c1","pin":"o"},"b":{"comp":"c2","pin":"in"}}
            ]}"#;
        let nl = build_json(&header(circuits)).unwrap();
        // Pins dissolve: constant + buffer + probe remain.
        assert_eq!(nl.comps.len(), 3);
        assert_eq!(nl.nets.len(), 2);
        let konst = &nl.comps[0];
        let buf = &nl.comps[1];
        let probe = &nl.comps[2];
        assert_eq!(konst.type_, "wiring.constant");
        assert_eq!(buf.type_, "gate.buffer");
        assert_eq!(buf.inst_path, "c1/c2/c2");
        // Signal flow: const.out net == buffer.in net; buffer.out net == probe.in net.
        assert_eq!(konst.pins[0].net, buf.pins[0].net);
        assert_eq!(buf.pins[1].net, probe.pins[0].net);
        // `net_map` covers **every** expansion (contract v1.4), keyed by
        // (instance path, circuit) with circuit-relative wire indices — so a
        // subcircuit sheet opened as a specific instance resolves to that
        // instance's nets, not the definition's or another instance's.
        let mut saw: BTreeMap<(String, String), BTreeSet<u32>> = BTreeMap::new();
        for e in &nl.net_map {
            saw.entry((e.instance.clone(), e.circuit.clone()))
                .or_default()
                .extend(e.wires.iter().map(|w| w.0));
        }
        let keys: Vec<(&str, &str)> = saw.keys().map(|(i, c)| (i.as_str(), c.as_str())).collect();
        assert_eq!(
            keys,
            vec![("", "main"), ("c1", "a"), ("c1/c2", "b"), ("c1/c2/c2", "c")]
        );
        for wires in saw.values() {
            assert_eq!(wires, &BTreeSet::from([0u32, 1u32]));
        }
    }

    #[test]
    fn splitter_nets_and_bitsize_mismatch() {
        // OK: 8-bit bus split 4/4 into matching pins.
        let ok = header(
            r#"{"name":"main","components":[
                {"id":"c0","type":"mem.register","pos":[0,0],"attrs":{"bitsize":8}},
                {"id":"c1","type":"wiring.splitter","pos":[3,0],"attrs":{"splits":{"lo":[0,1,2,3],"hi":[4,5,6,7]}}},
                {"id":"c2","type":"wiring.probe","pos":[6,0],"name":"lo","attrs":{"bitsize":4}}
            ],"wires":[
                {"a":{"comp":"c0","pin":"q"},"b":{"comp":"c1","pin":"bus"}},
                {"a":{"comp":"c1","pin":"lo"},"b":{"comp":"c2","pin":"in"}}
            ]}"#,
        );
        let nl = build_json(&ok).unwrap();
        let split = &nl.comps[1];
        assert_eq!(split.pins.iter().find(|p| p.pin == "bus").unwrap().width, 8);
        assert_eq!(split.pins.iter().find(|p| p.pin == "lo").unwrap().width, 4);

        // Mismatch: 8-bit bus onto a 4-bit probe.
        let bad = header(
            r#"{"name":"main","components":[
                {"id":"c0","type":"mem.register","pos":[0,0],"attrs":{"bitsize":8}},
                {"id":"c1","type":"wiring.probe","pos":[3,0],"name":"p","attrs":{"bitsize":4}}
            ],"wires":[
                {"a":{"comp":"c0","pin":"q"},"b":{"comp":"c1","pin":"in"}}
            ]}"#,
        );
        let errors = build_json(&bad).unwrap_err();
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].kind, LoadErrorKind::BitsizeMismatch);
        assert!(errors[0].message.contains("8 bits"));
        assert!(errors[0].message.contains("4 bits"));
        assert!(errors[0].message.contains("main: c0"));
        assert!(errors[0].message.contains("main: c1"));
    }

    #[test]
    fn named_components_are_hierarchical() {
        let json = header(
            r#"{"name":"reg_probe","components":[
                {"id":"c0","type":"wiring.probe","pos":[0,0],"name":"result"}
            ]},
            {"name":"main","components":[
                {"id":"u1","type":"subcircuit","pos":[0,0],"attrs":{"circuit":"reg_probe"}},
                {"id":"u2","type":"subcircuit","pos":[0,2],"attrs":{"circuit":"reg_probe"}},
                {"id":"c0","type":"mem.ram","pos":[5,0],"name":"imem"},
                {"id":"c1","type":"wiring.probe","pos":[5,2],"name":"top"}
            ]}"#,
        );
        let nl = build_json(&json).unwrap();
        let names: BTreeSet<&str> = nl.named.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(
            names,
            BTreeSet::from(["imem", "top", "u1/result", "u2/result"])
        );
        let imem = nl.named.iter().find(|n| n.name == "imem").unwrap();
        assert_eq!(imem.kind, NamedKind::Ram);
    }

    #[test]
    fn unconnected_subcircuit_pins_float_even_when_fully_open() {
        let json = header(
            r#"{"name":"inner","components":[
                {"id":"c0","type":"wiring.pin","pos":[0,0],"name":"x"},
                {"id":"c1","type":"wiring.pin","pos":[0,4],"name":"ghost"},
                {"id":"c2","type":"wiring.probe","pos":[4,0],"name":"p"}
            ],"wires":[
                {"a":{"comp":"c0","pin":"pin"},"b":{"comp":"c2","pin":"in"}}
            ]},
            {"name":"main","components":[
                {"id":"c0","type":"subcircuit","pos":[0,0],"attrs":{"circuit":"inner"}}
            ]}"#,
        );
        let nl = build_json(&json).unwrap();
        // Net 0 is the probe's connected net. The ghost pin (unwired on both
        // sides) is still a user-visible exposed occurrence, so it gets a
        // synthetic net of its own rather than disappearing; the instance pin
        // and its inlined child pin share it.
        assert_eq!(nl.nets.len(), 2);
        // The subcircuit input is unconnected in the parent: the net has a
        // sink but no driver → floating (runtime will halt on consume, §4.1).
        assert!(nl.nets[0].floating);
        assert_eq!(nl.nets[0].sinks.len(), 1);
        let ghost = nl
            .pin_map
            .iter()
            .find(|e| e.instance.is_empty() && e.circuit == "main" && e.pin == "ghost")
            .expect("parent instance pin for an open interface pin");
        assert!(nl.nets[ghost.net.idx()].floating);
        assert_eq!(
            ghost.net,
            nl.pin_map
                .iter()
                .find(|e| e.instance == "c0"
                    && e.circuit == "inner"
                    && e.pin == "pin"
                    && e.comp_id.idx() == 1)
                .expect("inner ghost pin")
                .net
        );
    }

    #[test]
    fn autoload_memories_are_hierarchical() {
        // F12: a memory inside a subcircuit instance is addressed by its
        // hierarchical name (`u1/imem`), matching the `named` registry.
        let json = header(
            r##"{"name":"chip","components":[
                {"id":"m","type":"mem.ram","pos":[0,0],"name":"imem",
                 "attrs":{"bitsize":32,"depth":16,"autoload":"prog.hex"}}
            ]},
            {"name":"main","components":[
                {"id":"u1","type":"subcircuit","pos":[0,0],"attrs":{"circuit":"chip"}},
                {"id":"u2","type":"subcircuit","pos":[0,4],"attrs":{"circuit":"chip"}},
                {"id":"t","type":"mem.rom","pos":[4,0],"name":"top",
                 "attrs":{"bitsize":32,"depth":16,"autoload":"top.hex"}}
            ]}"##,
        );
        let doc = crate::format::load_document(json.as_bytes()).unwrap();
        let loads = autoload_memories(&doc);
        assert_eq!(
            loads,
            vec![
                ("top".to_string(), "top.hex".to_string()),
                ("u1/imem".to_string(), "prog.hex".to_string()),
                ("u2/imem".to_string(), "prog.hex".to_string()),
            ]
        );
    }

    #[test]
    fn instance_cap() {
        let json = header(
            r#"{"name":"main","components":[
                {"id":"c0","type":"wiring.clock","pos":[0,0]},
                {"id":"c1","type":"gate.not","pos":[1,0]},
                {"id":"c2","type":"gate.not","pos":[2,0]},
                {"id":"c3","type":"gate.not","pos":[3,0]}
            ]}"#,
        );
        let doc = crate::format::load_document(json.as_bytes()).unwrap();
        let errors = build_with_cap(&doc, 3).unwrap_err();
        assert_eq!(errors.len(), 1);
        assert!(errors[0].message.contains("cap"));
    }

    #[test]
    fn root_selection() {
        // No "main": first circuit is the root.
        let json = header(r#"{"name":"only","components":[]}"#);
        let nl = build_json(&json).unwrap();
        assert_eq!(nl.root, 0);
    }

    #[test]
    fn perf_3p4k_components() {
        // Synthetic EC-project-scale circuit (DESIGN.md §2: ~3,443
        // components): 400 instances of a 3-gate cell + a 2200-gate chain.
        let mut main_comps = String::new();
        let mut main_wires = String::new();
        main_comps.push_str(
            r#"{"id":"src","type":"wiring.pin","pos":[0,0],"name":"src","attrs":{"bitsize":32}},"#,
        );
        let n_cells = 400;
        for i in 0..n_cells {
            main_comps.push_str(&format!(
                r#"{{"id":"cell{i}","type":"subcircuit","pos":[{},0],"attrs":{{"circuit":"cell"}}}},"#,
                i + 1
            ));
            let (from_pin, from_comp) = if i == 0 {
                ("pin", "src".to_string())
            } else {
                ("o", format!("cell{}", i - 1))
            };
            main_wires.push_str(&format!(
                r#"{{"a":{{"comp":"{from_comp}","pin":"{from_pin}"}},"b":{{"comp":"cell{i}","pin":"i"}}}},"#
            ));
        }
        // 2200-gate chain fed by the last cell.
        for i in 0..2200 {
            main_comps.push_str(&format!(
                r#"{{"id":"g{i}","type":"gate.not","pos":[{},2],"attrs":{{"bitsize":32}}}},"#,
                i
            ));
            let from = if i == 0 {
                format!(r#"{{"comp":"cell{}","pin":"o"}}"#, n_cells - 1)
            } else {
                format!(r#"{{"comp":"g{}","pin":"out"}}"#, i - 1)
            };
            main_wires.push_str(&format!(
                r#"{{"a":{from},"b":{{"comp":"g{i}","pin":"in"}}}},"#
            ));
        }
        main_comps.push_str(
            r#"{"id":"sink","type":"wiring.probe","pos":[9999,0],"name":"sink","attrs":{"bitsize":32}}"#,
        );
        main_wires.push_str(r#"{"a":{"comp":"g2199","pin":"out"},"b":{"comp":"sink","pin":"in"}}"#);

        let json = header(&format!(
            r#"{{"name":"cell","components":[
                {{"id":"i0","type":"wiring.pin","pos":[0,0],"name":"i","attrs":{{"bitsize":32}}}},
                {{"id":"o0","type":"wiring.pin","pos":[6,0],"name":"o","attrs":{{"isOutput":true,"bitsize":32}}}},
                {{"id":"n0","type":"gate.not","pos":[1,0],"attrs":{{"bitsize":32}}}},
                {{"id":"n1","type":"gate.not","pos":[3,0],"attrs":{{"bitsize":32}}}},
                {{"id":"n2","type":"gate.not","pos":[5,0],"attrs":{{"bitsize":32}}}}
            ],"wires":[
                {{"a":{{"comp":"i0","pin":"pin"}},"b":{{"comp":"n0","pin":"in"}}}},
                {{"a":{{"comp":"n0","pin":"out"}},"b":{{"comp":"n1","pin":"in"}}}},
                {{"a":{{"comp":"n1","pin":"out"}},"b":{{"comp":"n2","pin":"in"}}}},
                {{"a":{{"comp":"n2","pin":"out"}},"b":{{"comp":"o0","pin":"pin"}}}}
            ]}},
            {{"name":"main","components":[{main_comps}],"wires":[{main_wires}]}}"#
        ));

        let doc = crate::format::load_document(json.as_bytes()).unwrap();
        let start = std::time::Instant::now();
        let nl = build(&doc).unwrap();
        let elapsed = start.elapsed();
        eprintln!(
            "perf_3p4k: {} comps, {} nets built in {elapsed:?}",
            nl.comps.len(),
            nl.nets.len()
        );
        assert_eq!(nl.comps.len(), 400 * 3 + 2200 + 2); // 3402 + src + sink
                                                        // Generous bound to catch algorithmic regressions in debug builds;
                                                        // the <50 ms acceptance is measured in release mode.
        assert!(
            elapsed.as_secs() < 10,
            "netlist build too slow: {elapsed:?}"
        );
    }
}
