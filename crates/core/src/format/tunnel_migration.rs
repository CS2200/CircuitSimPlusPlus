//! v12 → v13 tunnel migration.
//!
//! v12 stored a tunnel as a wire `name`. v13 makes a tunnel a real two-pin
//! `wiring.tunnel` component whose `local` side is user copper and whose `net`
//! side is generated group wiring. This module performs that one-time
//! conversion over the typed document.
//!
//! The conversion is deliberately whole-component: old named wires can share
//! pins, be join parents, or be join children, so converting a wire alone would
//! break connectivity or leave dangling joins. Candidate groups are
//! `(electrical net, upper-cased old label)`; isolated old nets with the same
//! label receive distinct suffix labels.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value as Json};

use crate::components;

use super::{Circuit, Component, Endpoint, JoinEndpoint, JoinRef, PinEndpoint, Rotation, Wire};

/// Migrate a v12 document in place. Returns human-readable warnings for
/// candidate groups that fell back to plain copper.
pub fn migrate(doc: &mut super::Document) -> Vec<String> {
    let mut warnings = Vec::new();
    if doc.version != 12 {
        return warnings;
    }

    let pin_widths = circuit_pin_widths(&doc.circuits);
    for circuit in &mut doc.circuits {
        if circuit
            .wires
            .iter()
            .any(|w| w.name.as_deref().is_some_and(|n| !n.trim().is_empty()))
        {
            migrate_circuit(circuit, &pin_widths, &mut warnings);
        }
    }
    doc.version = 13;
    warnings
}

/// Normalize every v13 tunnel label: trim and upper-case non-empty labels.
/// Empty labels stay empty and mean "ungrouped".
pub fn normalize_tunnel_labels(doc: &mut super::Document) {
    for circuit in &mut doc.circuits {
        for comp in &mut circuit.components {
            if comp.type_ != "wiring.tunnel" {
                continue;
            }
            if let Some(Json::String(s)) = comp.attrs.get("label") {
                let label = s.trim().to_uppercase();
                if label.is_empty() {
                    comp.attrs.remove("label");
                } else {
                    comp.attrs.insert("label".to_string(), Json::String(label));
                }
            }
        }
    }
}

/// Each circuit's `wiring.pin` interface: `(pin name, width)`.
fn circuit_pin_widths(circuits: &[Circuit]) -> BTreeMap<String, Vec<(String, u32)>> {
    let mut out = BTreeMap::new();
    for c in circuits {
        let pins = c
            .components
            .iter()
            .filter(|comp| comp.type_ == "wiring.pin" && !comp.name.is_empty())
            .map(|comp| {
                let width = comp
                    .attrs
                    .get("bitsize")
                    .and_then(Json::as_u64)
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|n| (1..=components::MAX_BITSIZE).contains(n))
                    .unwrap_or(1);
                (comp.name.clone(), width)
            })
            .collect();
        out.insert(c.name.clone(), pins);
    }
    out
}

fn component_pins(
    comp: &Component,
    pin_widths: &BTreeMap<String, Vec<(String, u32)>>,
) -> Vec<(String, u32)> {
    if comp.type_ == "subcircuit" {
        return comp
            .attrs
            .get("circuit")
            .and_then(Json::as_str)
            .and_then(|name| pin_widths.get(name))
            .cloned()
            .unwrap_or_default();
    }
    components::pin_sigs(&comp.type_, &comp.attrs)
        .map(|sigs| sigs.into_iter().map(|s| (s.name, s.width)).collect())
        .unwrap_or_default()
}

/// Simple union-find over terminals. Only equivalence classes matter, so the
/// exact shape is not part of the migration's determinism.
struct Uf {
    parent: Vec<usize>,
}

impl Uf {
    fn new() -> Self {
        Uf { parent: Vec::new() }
    }
    fn add(&mut self) -> usize {
        let id = self.parent.len();
        self.parent.push(id);
        id
    }
    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            let next = self.parent[x];
            self.parent[x] = self.parent[next];
            x = next;
        }
        x
    }
    fn union(&mut self, a: usize, b: usize) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra != rb {
            self.parent[rb] = ra;
        }
    }
}

struct Group {
    /// Earliest old-wire index, for document-order suffix assignment.
    first_wire: usize,
    wires: Vec<usize>,
    base: String,
    fallback: bool,
    label: Option<String>,
    width: u32,
    color: Option<String>,
}

#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

impl Point {
    fn key(self) -> (i64, i64) {
        (
            (self.x * 1000.0).round() as i64,
            (self.y * 1000.0).round() as i64,
        )
    }
}

enum LocalAttach {
    Pin {
        comp: String,
        pin: String,
        at: Point,
    },
    Join {
        parent_wire: usize,
        segment: u32,
        at: Point,
    },
    /// The port's local pin is used directly by a re-pointed kept wire or a
    /// cross-group plain wire.
    Direct,
}

struct PortPlan {
    group: usize,
    pos: [i32; 2],
    local: Point,
    net: Point,
    color: Option<String>,
    attach: LocalAttach,
}

struct Plan {
    ports: Vec<PortPlan>,
    /// `(old kept wire, endpoint index)` → port index for a tap onto a group wire.
    tap_endpoint: BTreeMap<(usize, usize), usize>,
    /// Port pairs for joins between two converted groups.
    cross_links: Vec<(usize, usize, Option<String>)>,
}

impl Plan {
    fn empty() -> Self {
        Plan {
            ports: Vec::new(),
            tap_endpoint: BTreeMap::new(),
            cross_links: Vec::new(),
        }
    }
}

fn migrate_circuit(
    circuit: &mut Circuit,
    pin_widths: &BTreeMap<String, Vec<(String, u32)>>,
    warnings: &mut Vec<String>,
) {
    let old_components = circuit.components.clone();
    let old_wires = circuit.wires.clone();
    let comp_idx_by_id: BTreeMap<&str, usize> = old_components
        .iter()
        .enumerate()
        .map(|(i, c)| (c.id.as_str(), i))
        .collect();

    // ---- Connectivity per old circuit: one node per pin and per wire.
    let mut uf = Uf::new();
    let mut pin_nodes: BTreeMap<(usize, String), usize> = BTreeMap::new();
    let mut pin_width_by_node: BTreeMap<usize, u32> = BTreeMap::new();
    for (ci, comp) in old_components.iter().enumerate() {
        for (pin, width) in component_pins(comp, pin_widths) {
            let node = uf.add();
            pin_nodes.insert((ci, pin), node);
            pin_width_by_node.insert(node, width);
        }
    }
    let wire_nodes: Vec<usize> = old_wires.iter().map(|_| uf.add()).collect();
    for (i, wire) in old_wires.iter().enumerate() {
        for ep in [&wire.a, &wire.b] {
            let node = match ep {
                Endpoint::Pin(p) => comp_idx_by_id
                    .get(p.comp.as_str())
                    .and_then(|&ci| pin_nodes.get(&(ci, p.pin.clone())))
                    .copied(),
                Endpoint::Join(j) => old_wires
                    .get(j.join.wire as usize)
                    .map(|_| wire_nodes[j.join.wire as usize]),
                Endpoint::Free(_) => None,
            };
            if let Some(node) = node {
                uf.union(wire_nodes[i], node);
            }
        }
    }
    let mut net_widths: BTreeMap<usize, u32> = BTreeMap::new();
    for (&node, &width) in &pin_width_by_node {
        let root = uf.find(node);
        net_widths
            .entry(root)
            .and_modify(|w| *w = (*w).max(width))
            .or_insert(width);
    }
    let wire_net: Vec<usize> = wire_nodes.iter().map(|&n| uf.find(n)).collect();

    // ---- Candidate groups: (net, upper-cased label).
    let mut groups: Vec<Group> = Vec::new();
    let mut by_key: BTreeMap<(usize, String), usize> = BTreeMap::new();
    for (i, wire) in old_wires.iter().enumerate() {
        let Some(name) = wire.name.as_deref() else {
            continue;
        };
        let base = name.trim().to_uppercase();
        if base.is_empty() {
            continue;
        }
        let key = (wire_net[i], base.clone());
        let gi = *by_key.entry(key).or_insert_with(|| {
            groups.push(Group {
                first_wire: i,
                wires: Vec::new(),
                base,
                fallback: false,
                label: None,
                width: net_widths.get(&wire_net[i]).copied().unwrap_or(1),
                color: None,
            });
            groups.len() - 1
        });
        let g = &mut groups[gi];
        if g.wires.is_empty() {
            g.color = wire.color.clone();
        }
        g.wires.push(i);
    }
    if groups.is_empty() {
        return;
    }
    groups.sort_by_key(|g| g.first_wire);
    let mut group_of_wire: Vec<Option<usize>> = vec![None; old_wires.len()];
    for (gi, g) in groups.iter().enumerate() {
        for &wi in &g.wires {
            group_of_wire[wi] = Some(gi);
        }
    }

    // A group with a free endpoint, or fewer than two distinct raw attachment
    // points, is converted as plain copper instead.
    for g in &mut groups {
        let mut attachments: BTreeSet<String> = BTreeSet::new();
        let mut free = false;
        for &wi in &g.wires {
            let wire = &old_wires[wi];
            for (end, ep) in [&wire.a, &wire.b].into_iter().enumerate() {
                match ep {
                    Endpoint::Pin(p) => {
                        attachments.insert(format!("p:{}:{}", p.comp, p.pin));
                    }
                    Endpoint::Join(j) => {
                        let parent = j.join.wire as usize;
                        if group_of_wire.get(parent).copied().flatten()
                            == Some(group_of_wire[wi].expect("named wire has a group"))
                        {
                            // Internal to the same group.
                        } else {
                            let key = point_key(wire_endpoint(wire, end));
                            attachments.insert(format!(
                                "j:{}:{}:{}:{}",
                                parent, j.join.segment, key.0, key.1
                            ));
                        }
                    }
                    Endpoint::Free(_) => free = true,
                }
            }
        }
        g.fallback = free || attachments.len() < 2;
    }

    // ---- Assign labels, plan, and demote groups whose plan yields < 2 ports.
    let (groups, plan) = loop {
        assign_labels(&mut groups);
        let removed: Vec<bool> = group_of_wire
            .iter()
            .map(|g| g.is_some_and(|gi| !groups[gi].fallback))
            .collect();
        let plan = plan_ports(
            &old_wires,
            &groups,
            &group_of_wire,
            &removed,
            &comp_idx_by_id,
        );
        let mut changed = false;
        for (gi, g) in groups.iter_mut().enumerate() {
            if !g.fallback && plan.ports.iter().filter(|p| p.group == gi).count() < 2 {
                g.fallback = true;
                changed = true;
            }
        }
        if !changed {
            break (groups, plan);
        }
    };

    let removed: Vec<bool> = group_of_wire
        .iter()
        .map(|g| g.is_some_and(|gi| !groups[gi].fallback))
        .collect();

    for g in &groups {
        if g.fallback && !g.wires.is_empty() {
            warnings.push(format!(
                "{}: tunnel '{}' kept as plain wire (free end or too few attachments)",
                circuit.name, g.base
            ));
        }
    }

    // ---- Build components: old ones plus one tunnel port per plan entry.
    let used_ids: BTreeSet<String> = old_components.iter().map(|c| c.id.clone()).collect();
    let mut next_id = 0usize;
    let mut port_ids: Vec<String> = Vec::with_capacity(plan.ports.len());
    for _ in &plan.ports {
        loop {
            let id = format!("tn{next_id}");
            next_id += 1;
            if !used_ids.contains(&id) && !port_ids.iter().any(|x| x == &id) {
                port_ids.push(id);
                break;
            }
        }
    }
    let mut components = old_components;
    for (pi, port) in plan.ports.iter().enumerate() {
        let mut attrs = Map::new();
        attrs.insert(
            "label".to_string(),
            Json::String(groups[port.group].label.clone().unwrap_or_default()),
        );
        attrs.insert("bitsize".to_string(), Json::from(groups[port.group].width));
        if let Some(color) = &port.color {
            attrs.insert("color".to_string(), Json::String(color.clone()));
        }
        components.push(Component {
            id: port_ids[pi].clone(),
            type_: "wiring.tunnel".to_string(),
            pos: port.pos,
            rot: Rotation::E,
            name: String::new(),
            name_pos: None,
            attrs,
        });
    }

    // ---- Kept old wires, with joins remapped and taps turned into port pins.
    let mut new_wires: Vec<Wire> = Vec::new();
    // Pre-compute every kept wire's new index BEFORE rewriting joins. A join
    // may point FORWARD to a wire later in the old array; assigning lazily
    // would leave that index stale after earlier removals shifted the table.
    let mut kept_new_idx: Vec<Option<usize>> = vec![None; old_wires.len()];
    let mut next_kept = 0usize;
    for (i, _) in old_wires.iter().enumerate() {
        if !removed[i] {
            kept_new_idx[i] = Some(next_kept);
            next_kept += 1;
        }
    }
    for (i, wire) in old_wires.iter().enumerate() {
        if removed[i] {
            continue;
        }
        let mut w = wire.clone();
        w.name = None;
        let mut taps: Vec<(usize, usize)> = Vec::new();
        for end in [0usize, 1usize] {
            let ep = if end == 0 { &mut w.a } else { &mut w.b };
            let Endpoint::Join(j) = ep else {
                continue;
            };
            let parent = j.join.wire as usize;
            if removed.get(parent).copied().unwrap_or(false) {
                if let Some(&pi) = plan.tap_endpoint.get(&(i, end)) {
                    *ep = Endpoint::Pin(PinEndpoint {
                        comp: port_ids[pi].clone(),
                        pin: "local".to_string(),
                    });
                    taps.push((end, pi));
                }
            } else {
                j.join.wire = kept_new_idx
                    .get(parent)
                    .and_then(|x| *x)
                    .unwrap_or(j.join.wire as usize) as u32;
            }
        }
        for (end, pi) in taps {
            let at = plan.ports[pi].local;
            set_wire_endpoint_point(&mut w, end, at);
        }
        new_wires.push(w);
    }

    // ---- Local leads from ports to their original pin or kept parent.
    for (pi, port) in plan.ports.iter().enumerate() {
        let (a, b, at) = match &port.attach {
            LocalAttach::Pin { comp, pin, at } => (
                Endpoint::Pin(PinEndpoint {
                    comp: port_ids[pi].clone(),
                    pin: "local".to_string(),
                }),
                Endpoint::Pin(PinEndpoint {
                    comp: comp.clone(),
                    pin: pin.clone(),
                }),
                *at,
            ),
            LocalAttach::Join {
                parent_wire,
                segment,
                at,
            } => {
                let Some(parent) = kept_new_idx.get(*parent_wire).and_then(|x| *x) else {
                    continue;
                };
                (
                    Endpoint::Pin(PinEndpoint {
                        comp: port_ids[pi].clone(),
                        pin: "local".to_string(),
                    }),
                    Endpoint::Join(JoinEndpoint {
                        join: JoinRef {
                            wire: parent as u32,
                            segment: *segment,
                        },
                    }),
                    *at,
                )
            }
            LocalAttach::Direct => continue,
        };
        new_wires.push(Wire {
            a,
            b,
            points: vec![[port.local.x, port.local.y], [at.x, at.y]],
            color: port.color.clone(),
            name: None,
            midpoints: Vec::new(),
            flip: false,
        });
    }

    // ---- Plain links between ports that belonged to two converted groups.
    for (a, b, color) in &plan.cross_links {
        let (pa, pb) = (&plan.ports[*a], &plan.ports[*b]);
        new_wires.push(Wire {
            a: Endpoint::Pin(PinEndpoint {
                comp: port_ids[*a].clone(),
                pin: "local".to_string(),
            }),
            b: Endpoint::Pin(PinEndpoint {
                comp: port_ids[*b].clone(),
                pin: "local".to_string(),
            }),
            points: vec![[pa.local.x, pa.local.y], [pb.local.x, pb.local.y]],
            color: color.clone(),
            name: None,
            midpoints: Vec::new(),
            flip: false,
        });
    }

    // ---- Generated net-side network per converted group.
    for (gi, g) in groups.iter().enumerate() {
        if g.fallback {
            continue;
        }
        let ports: Vec<usize> = plan
            .ports
            .iter()
            .enumerate()
            .filter(|(_, p)| p.group == gi)
            .map(|(i, _)| i)
            .collect();
        if ports.len() < 2 {
            continue;
        }
        if ports.len() == 2 {
            let (a, b) = (ports[0], ports[1]);
            let (pa, pb) = (&plan.ports[a], &plan.ports[b]);
            new_wires.push(Wire {
                a: Endpoint::Pin(PinEndpoint {
                    comp: port_ids[a].clone(),
                    pin: "net".to_string(),
                }),
                b: Endpoint::Pin(PinEndpoint {
                    comp: port_ids[b].clone(),
                    pin: "net".to_string(),
                }),
                points: vec![[pa.net.x, pa.net.y], [pb.net.x, pb.net.y]],
                color: pa.color.clone(),
                name: None,
                midpoints: Vec::new(),
                flip: false,
            });
            continue;
        }
        // The hub is a real backbone between two member `net` pins; the rest
        // join its segment. Free-free wire stops cannot be a join parent in
        // the netlist (nothing anchors them), so the hub must be pin-anchored.
        let (a, b) = (ports[0], ports[1]);
        let (pa, pb) = (&plan.ports[a], &plan.ports[b]);
        let hub_idx = new_wires.len();
        new_wires.push(Wire {
            a: Endpoint::Pin(PinEndpoint {
                comp: port_ids[a].clone(),
                pin: "net".to_string(),
            }),
            b: Endpoint::Pin(PinEndpoint {
                comp: port_ids[b].clone(),
                pin: "net".to_string(),
            }),
            points: vec![[pa.net.x, pa.net.y], [pb.net.x, pb.net.y]],
            color: pa.color.clone(),
            name: None,
            midpoints: Vec::new(),
            flip: false,
        });
        let join_at = Point {
            x: (pa.net.x + pb.net.x) / 2.0,
            y: (pa.net.y + pb.net.y) / 2.0,
        };
        for &pi in &ports[2..] {
            let port = &plan.ports[pi];
            new_wires.push(Wire {
                a: Endpoint::Pin(PinEndpoint {
                    comp: port_ids[pi].clone(),
                    pin: "net".to_string(),
                }),
                b: Endpoint::Join(JoinEndpoint {
                    join: JoinRef {
                        wire: hub_idx as u32,
                        segment: 0,
                    },
                }),
                points: vec![[port.net.x, port.net.y], [join_at.x, join_at.y]],
                color: port.color.clone(),
                name: None,
                midpoints: Vec::new(),
                flip: false,
            });
        }
    }

    circuit.components = components;
    circuit.wires = new_wires;
}

fn assign_labels(groups: &mut [Group]) {
    let reserved: BTreeSet<String> = groups
        .iter()
        .filter(|g| !g.fallback)
        .map(|g| g.base.clone())
        .collect();
    let mut assigned: BTreeSet<String> = BTreeSet::new();
    let mut order: Vec<usize> = groups
        .iter()
        .enumerate()
        .filter(|(_, g)| !g.fallback)
        .map(|(i, _)| i)
        .collect();
    order.sort_by_key(|&i| (groups[i].first_wire, groups[i].base.clone()));
    for gi in &order {
        groups[*gi].label = None;
    }
    for gi in &order {
        let gi = *gi;
        let base = groups[gi].base.clone();
        let label = if !assigned.contains(&base) {
            base.clone()
        } else {
            let mut n = 0usize;
            loop {
                let candidate = format!("{base}{n}");
                if !reserved.contains(&candidate) && !assigned.contains(&candidate) {
                    break candidate;
                }
                n += 1;
            }
        };
        assigned.insert(label.clone());
        groups[gi].label = Some(label);
    }
}

fn plan_ports(
    old_wires: &[Wire],
    groups: &[Group],
    group_of_wire: &[Option<usize>],
    removed: &[bool],
    comp_idx_by_id: &BTreeMap<&str, usize>,
) -> Plan {
    let mut plan = Plan::empty();
    let mut pin_ports: BTreeMap<(usize, usize, String), usize> = BTreeMap::new();
    let mut join_ports: BTreeMap<(usize, usize, u32, (i64, i64)), usize> = BTreeMap::new();
    let mut tap_ports: BTreeMap<(usize, u32, (i64, i64)), usize> = BTreeMap::new();
    let mut cross_ports: BTreeMap<(usize, u32, (i64, i64), usize), usize> = BTreeMap::new();

    // Converted group wires' own attachments.
    for (gi, g) in groups.iter().enumerate() {
        if g.fallback {
            continue;
        }
        for &wi in &g.wires {
            let wire = &old_wires[wi];
            for (end, ep) in [&wire.a, &wire.b].into_iter().enumerate() {
                let at = wire_endpoint(wire, end);
                match ep {
                    Endpoint::Pin(p) => {
                        let Some(&ci) = comp_idx_by_id.get(p.comp.as_str()) else {
                            continue;
                        };
                        let key = (gi, ci, p.pin.clone());
                        if let std::collections::btree_map::Entry::Vacant(e) = pin_ports.entry(key)
                        {
                            let pos = port_pos(at, -2);
                            e.insert(plan.ports.len());
                            plan.ports.push(PortPlan {
                                group: gi,
                                pos,
                                local: local_pin(pos),
                                net: net_pin(pos),
                                color: wire.color.clone(),
                                attach: LocalAttach::Pin {
                                    comp: p.comp.clone(),
                                    pin: p.pin.clone(),
                                    at,
                                },
                            });
                        }
                    }
                    Endpoint::Join(j) => {
                        let parent = j.join.wire as usize;
                        if group_of_wire.get(parent).copied().flatten() == Some(gi) {
                            continue; // internal to the same group
                        }
                        if removed.get(parent).copied().unwrap_or(false) {
                            let pg = group_of_wire[parent].expect("removed wire has a group");
                            let key = (parent, j.join.segment, at.key());
                            let child =
                                if let Some(&pi) = cross_ports.get(&(key.0, key.1, key.2, gi)) {
                                    pi
                                } else {
                                    let pos = port_pos(at, -3);
                                    let pi = plan.ports.len();
                                    plan.ports.push(PortPlan {
                                        group: gi,
                                        pos,
                                        local: local_pin(pos),
                                        net: net_pin(pos),
                                        color: wire.color.clone(),
                                        attach: LocalAttach::Direct,
                                    });
                                    cross_ports.insert((key.0, key.1, key.2, gi), pi);
                                    pi
                                };
                            let parent_port =
                                if let Some(&pi) = cross_ports.get(&(key.0, key.1, key.2, pg)) {
                                    pi
                                } else {
                                    let pos = port_pos(at, -1);
                                    let pi = plan.ports.len();
                                    plan.ports.push(PortPlan {
                                        group: pg,
                                        pos,
                                        local: local_pin(pos),
                                        net: net_pin(pos),
                                        color: groups[pg].color.clone(),
                                        attach: LocalAttach::Direct,
                                    });
                                    cross_ports.insert((key.0, key.1, key.2, pg), pi);
                                    pi
                                };
                            if child != parent_port
                                && !plan.cross_links.iter().any(|(a, b, _)| {
                                    (*a == child && *b == parent_port)
                                        || (*a == parent_port && *b == child)
                                })
                            {
                                plan.cross_links
                                    .push((child, parent_port, wire.color.clone()));
                            }
                        } else {
                            let mid =
                                segment_midpoint(old_wires, parent, j.join.segment).unwrap_or(at);
                            let key = (gi, parent, j.join.segment, at.key());
                            if let std::collections::btree_map::Entry::Vacant(e) =
                                join_ports.entry(key)
                            {
                                let pos = port_pos(mid, -2);
                                e.insert(plan.ports.len());
                                plan.ports.push(PortPlan {
                                    group: gi,
                                    pos,
                                    local: local_pin(pos),
                                    net: net_pin(pos),
                                    color: wire.color.clone(),
                                    attach: LocalAttach::Join {
                                        parent_wire: parent,
                                        segment: j.join.segment,
                                        at: mid,
                                    },
                                });
                            }
                        }
                    }
                    Endpoint::Free(_) => {}
                }
            }
        }
    }

    // Kept wires that join a converted group wire become tap ports.
    for (wi, wire) in old_wires.iter().enumerate() {
        if removed.get(wi).copied().unwrap_or(false) {
            continue;
        }
        for (end, ep) in [&wire.a, &wire.b].into_iter().enumerate() {
            let Endpoint::Join(j) = ep else {
                continue;
            };
            let parent = j.join.wire as usize;
            if !removed.get(parent).copied().unwrap_or(false) {
                continue;
            }
            let Some(gi) = group_of_wire.get(parent).copied().flatten() else {
                continue;
            };
            let at = wire_endpoint(wire, end);
            let key = (parent, j.join.segment, at.key());
            let pi = if let Some(&pi) = tap_ports.get(&key) {
                pi
            } else {
                let pos = port_pos(at, -3);
                let pi = plan.ports.len();
                plan.ports.push(PortPlan {
                    group: gi,
                    pos,
                    local: local_pin(pos),
                    net: net_pin(pos),
                    color: wire.color.clone(),
                    attach: LocalAttach::Direct,
                });
                tap_ports.insert(key, pi);
                pi
            };
            plan.tap_endpoint.insert((wi, end), pi);
        }
    }

    plan
}

fn port_pos(at: Point, offset_x: i32) -> [i32; 2] {
    [at.x.round() as i32 + offset_x, at.y.round() as i32 - 1]
}

fn local_pin(pos: [i32; 2]) -> Point {
    Point {
        x: f64::from(pos[0]) + 3.0,
        y: f64::from(pos[1]) + 1.0,
    }
}

fn net_pin(pos: [i32; 2]) -> Point {
    Point {
        x: f64::from(pos[0]),
        y: f64::from(pos[1]) + 1.0,
    }
}

fn wire_endpoint(wire: &Wire, end: usize) -> Point {
    if let Some(p) = if end == 0 {
        wire.points.first()
    } else {
        wire.points.last()
    } {
        return Point { x: p[0], y: p[1] };
    }
    match if end == 0 { &wire.a } else { &wire.b } {
        Endpoint::Free(f) => Point {
            x: f.free[0],
            y: f.free[1],
        },
        _ => Point { x: 0.0, y: 0.0 },
    }
}

fn set_wire_endpoint_point(wire: &mut Wire, end: usize, at: Point) {
    if wire.points.is_empty() {
        return;
    }
    if end == 0 {
        wire.points[0] = [at.x, at.y];
    } else {
        let last = wire.points.len() - 1;
        wire.points[last] = [at.x, at.y];
    }
}

fn segment_midpoint(wires: &[Wire], wire: usize, segment: u32) -> Option<Point> {
    let w = wires.get(wire)?;
    let (a, b) = if w.points.len() >= 2 {
        let s = segment as usize;
        if s + 1 >= w.points.len() {
            return None;
        }
        (w.points[s], w.points[s + 1])
    } else {
        let a = wire_endpoint(w, 0);
        let b = wire_endpoint(w, 1);
        ([a.x, a.y], [b.x, b.y])
    };
    Some(Point {
        x: (a[0] + b[0]) / 2.0,
        y: (a[1] + b[1]) / 2.0,
    })
}

fn point_key(at: Point) -> (i64, i64) {
    at.key()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(circuits: &str) -> String {
        format!(
            r#"{{"format":"circuitsim-plus-plus","version":12,"name":"t",
                "settings":{{"clockHz":1,"delayTable":"mips-r2000-2um-v1"}},
                "circuits":[{circuits}]}}"#
        )
    }

    fn load(json: &str) -> super::super::Document {
        super::super::load_document(json.as_bytes()).expect("migration test doc must load")
    }

    fn tunnel_labels(doc: &super::super::Document) -> Vec<String> {
        doc.circuits[0]
            .components
            .iter()
            .filter(|c| c.type_ == "wiring.tunnel")
            .map(|c| {
                c.attrs
                    .get("label")
                    .and_then(Json::as_str)
                    .unwrap_or("")
                    .to_string()
            })
            .collect()
    }

    fn is_tunnel_pin(ep: &Endpoint, pin: &str) -> bool {
        ep.as_pin().is_some_and(|(_, p)| p == pin)
    }

    #[test]
    fn one_named_wire_becomes_ports_and_a_generated_link() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"wiring.probe","pos":[6,0]}
            ], "wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"in"},
                 "points":[[3,1],[6,1]],"name":"Bus"}
            ]}"#,
        );
        let doc = load(&json);
        assert_eq!(doc.version, 13);
        assert_eq!(tunnel_labels(&doc), vec!["BUS", "BUS"]);
        assert!(doc.circuits[0].wires.iter().all(|w| w.name.is_none()));
        assert_eq!(
            doc.circuits[0]
                .wires
                .iter()
                .filter(|w| is_tunnel_pin(&w.a, "local") || is_tunnel_pin(&w.b, "local"))
                .count(),
            2,
            "one local lead per original pin"
        );
        assert_eq!(
            doc.circuits[0]
                .wires
                .iter()
                .filter(|w| is_tunnel_pin(&w.a, "net") && is_tunnel_pin(&w.b, "net"))
                .count(),
            1,
            "two ports get one direct net link"
        );
        let nl = crate::netlist::build(&doc).expect("migrated netlist must build");
        assert_eq!(nl.net_ids_of_label("BUS").len(), 1);
        assert_eq!(nl.nets.len(), 1, "the tunnel joins the two local sides");
    }

    #[test]
    fn isolated_old_nets_with_the_same_label_get_distinct_labels() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"wiring.probe","pos":[6,0]},
                {"id":"c2","type":"wiring.constant","pos":[0,4],"attrs":{"value":"1"}},
                {"id":"c3","type":"wiring.probe","pos":[6,4]}
            ], "wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"in"},
                 "points":[[3,1],[6,1]],"name":"Wire"},
                {"a":{"comp":"c2","pin":"out"},"b":{"comp":"c3","pin":"in"},
                 "points":[[3,5],[6,5]],"name":"wire"}
            ]}"#,
        );
        let doc = load(&json);
        assert_eq!(tunnel_labels(&doc), vec!["WIRE", "WIRE", "WIRE0", "WIRE0"]);
        let nl = crate::netlist::build(&doc).expect("migrated netlist must build");
        assert_eq!(nl.net_ids_of_label("WIRE").len(), 1);
        assert_eq!(nl.net_ids_of_label("WIRE0").len(), 1);
    }

    #[test]
    fn an_existing_suffix_label_is_reserved() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"wiring.probe","pos":[6,0]},
                {"id":"c2","type":"wiring.constant","pos":[0,4],"attrs":{"value":"1"}},
                {"id":"c3","type":"wiring.probe","pos":[6,4]},
                {"id":"c4","type":"wiring.constant","pos":[0,8],"attrs":{"value":"1"}},
                {"id":"c5","type":"wiring.probe","pos":[6,8]}
            ], "wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"in"},
                 "points":[[3,1],[6,1]],"name":"WIRE"},
                {"a":{"comp":"c2","pin":"out"},"b":{"comp":"c3","pin":"in"},
                 "points":[[3,5],[6,5]],"name":"WIRE"},
                {"a":{"comp":"c4","pin":"out"},"b":{"comp":"c5","pin":"in"},
                 "points":[[3,9],[6,9]],"name":"WIRE0"}
            ]}"#,
        );
        let doc = load(&json);
        let labels = tunnel_labels(&doc);
        assert_eq!(labels.iter().filter(|l| *l == "WIRE").count(), 2);
        assert_eq!(labels.iter().filter(|l| *l == "WIRE1").count(), 2);
        assert_eq!(labels.iter().filter(|l| *l == "WIRE0").count(), 2);
    }

    #[test]
    fn a_free_ended_group_falls_back_to_plain_copper() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}}
            ], "wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"free":[6,1]},
                 "points":[[3,1],[6,1]],"name":"DANGLING"}
            ]}"#,
        );
        let doc = load(&json);
        assert!(tunnel_labels(&doc).is_empty());
        assert_eq!(doc.circuits[0].wires.len(), 1);
        assert!(doc.circuits[0].wires[0].name.is_none());
        assert!(matches!(doc.circuits[0].wires[0].b, Endpoint::Free(_)));
    }

    #[test]
    fn a_shared_pin_dedupes_to_one_port() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"wiring.probe","pos":[6,0]},
                {"id":"c2","type":"wiring.probe","pos":[6,2]},
                {"id":"c3","type":"wiring.probe","pos":[6,4]}
            ], "wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"in"},
                 "points":[[3,1],[6,1]],"name":"CLK"},
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c2","pin":"in"},
                 "points":[[3,1],[6,3]],"name":"CLK"},
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c3","pin":"in"},
                 "points":[[3,1],[6,5]],"name":"CLK"}
            ]}"#,
        );
        let doc = load(&json);
        assert_eq!(tunnel_labels(&doc).len(), 4, "one source + three loads");
        let nl = crate::netlist::build(&doc).expect("migrated netlist must build");
        assert_eq!(nl.net_ids_of_label("CLK").len(), 1);
        assert_eq!(
            doc.circuits[0]
                .wires
                .iter()
                .filter(|w| matches!(w.a, Endpoint::Free(_)) || matches!(w.b, Endpoint::Free(_)))
                .count(),
            0,
            "the generated backbone is pin-anchored; no free hub ends"
        );
    }

    #[test]
    fn a_forward_join_remaps_through_an_earlier_removal() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"wiring.probe","pos":[8,0]},
                {"id":"c2","type":"wiring.constant","pos":[0,4],"attrs":{"value":"1"}},
                {"id":"c3","type":"wiring.probe","pos":[8,4]},
                {"id":"c4","type":"wiring.constant","pos":[0,8],"attrs":{"value":"1"}},
                {"id":"c5","type":"wiring.probe","pos":[8,8]}
            ], "wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"in"},
                 "points":[[3,1],[6,1]],"name":"CLK"},
                {"a":{"comp":"c2","pin":"out"},"b":{"join":{"wire":2,"segment":0}},
                 "points":[[3,5],[4.5,5]]},
                {"a":{"comp":"c4","pin":"out"},"b":{"comp":"c5","pin":"in"},
                 "points":[[3,9],[6,9]]}
            ]}"#,
        );
        let doc = load(&json);
        let wires = &doc.circuits[0].wires;
        assert_eq!(
            wires[0].b,
            Endpoint::Join(JoinEndpoint {
                join: JoinRef {
                    wire: 1,
                    segment: 0
                }
            }),
            "the forward join follows the kept parent after the named wire is removed"
        );
        assert!(matches!(wires[1].a, Endpoint::Pin(_)));
        crate::netlist::build(&doc).expect("migrated netlist must build");
    }

    #[test]
    fn a_plain_branch_onto_a_group_wire_keeps_its_connection() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"wiring.probe","pos":[6,0]},
                {"id":"c2","type":"wiring.constant","pos":[0,4],"attrs":{"value":"1"}}
            ], "wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"in"},
                 "points":[[3,1],[6,1]],"name":"BUS"},
                {"a":{"comp":"c2","pin":"out"},"b":{"join":{"wire":0,"segment":0}},
                 "points":[[3,5],[4.5,1]]}
            ]}"#,
        );
        let doc = load(&json);
        assert_eq!(tunnel_labels(&doc).len(), 3, "two ends plus the branch tap");
        assert!(doc.circuits[0].wires.iter().all(|w| w.name.is_none()));
        let nl = crate::netlist::build(&doc).expect("migrated netlist must build");
        assert_eq!(nl.nets.len(), 1, "the branch joins the tunnel net");
        assert_eq!(nl.net_ids_of_label("BUS").len(), 1);
    }

    #[test]
    fn a_group_endpoint_joining_a_plain_parent_keeps_connectivity() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"a","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"b","type":"wiring.probe","pos":[20,0]},
                {"id":"c","type":"wiring.constant","pos":[0,8],"attrs":{"value":"1"}}
            ], "wires":[
                {"a":{"comp":"a","pin":"out"},"b":{"comp":"b","pin":"in"},
                 "points":[[5,1],[20,1]]},
                {"a":{"comp":"c","pin":"out"},"b":{"join":{"wire":0,"segment":0}},
                 "points":[[5,9],[12.5,1]],"name":"TAP"}
            ]}"#,
        );
        let doc = load(&json);
        let nl = crate::netlist::build(&doc).expect("migrated netlist must build");
        let net = |label: &str| -> u32 {
            nl.comps
                .iter()
                .find(|c| c.def_id == label)
                .and_then(|c| c.pins.first())
                .map(|p| p.net.idx() as u32)
                .unwrap()
        };
        assert_eq!(net("a"), net("b"), "the plain parent net stays connected");
        assert_eq!(
            net("c"),
            net("b"),
            "the tunnel's join endpoint still reaches the parent net"
        );
        assert_eq!(nl.net_ids_of_label("TAP").len(), 1);
    }

    #[test]
    fn migration_is_deterministic_and_idempotent() {
        let json = header(
            r#"{ "name":"main", "components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"wiring.probe","pos":[6,0]},
                {"id":"c2","type":"wiring.constant","pos":[0,4],"attrs":{"value":"1"}},
                {"id":"c3","type":"wiring.probe","pos":[6,4]},
                {"id":"c4","type":"wiring.constant","pos":[0,8],"attrs":{"value":"1"}}
            ], "wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"in"},
                 "points":[[3,1],[6,1]],"name":"Wire"},
                {"a":{"comp":"c2","pin":"out"},"b":{"comp":"c3","pin":"in"},
                 "points":[[3,5],[6,5]],"name":"wire"},
                {"a":{"comp":"c4","pin":"out"},"b":{"free":[6,9]},
                 "points":[[3,9],[6,9]],"name":"free one"}
            ]}"#,
        );
        let a = load(&json);
        let b = load(&json);
        assert_eq!(a, b, "the same bytes migrate to the same document");
        let text = super::super::canonical_text(&a);
        let reloaded =
            super::super::load_document(text.as_bytes()).expect("canonical v13 must load");
        assert_eq!(
            a, reloaded,
            "a migrated document round-trips without changing"
        );
    }

    #[test]
    fn v13_labels_are_uppercased_and_empty_labels_are_allowed() {
        let json = r#"{
            "format":"circuitsim-plus-plus","version":13,"name":"t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits":[{"name":"main","components":[
                {"id":"t1","type":"wiring.tunnel","pos":[0,0],
                 "attrs":{"label":"  bus  ","bitsize":1}},
                {"id":"t2","type":"wiring.tunnel","pos":[4,0],"attrs":{}},
                {"id":"t3","type":"wiring.tunnel","pos":[8,0],
                 "attrs":{"label":"   "}}
            ],"wires":[]}]
        }"#;
        let doc = super::super::load_document(json.as_bytes()).expect("v13 must load");
        let labels: Vec<Option<&str>> = doc.circuits[0]
            .components
            .iter()
            .filter(|c| c.type_ == "wiring.tunnel")
            .map(|c| c.attrs.get("label").and_then(Json::as_str))
            .collect();
        assert_eq!(labels, vec![Some("BUS"), None, None]);
    }

    #[test]
    fn a_v13_wire_name_is_rejected() {
        let json = r#"{
            "format":"circuitsim-plus-plus","version":13,"name":"t",
            "settings":{"clockHz":1,"delayTable":"mips-r2000-2um-v1"},
            "circuits":[{"name":"main","components":[
                {"id":"c0","type":"wiring.constant","pos":[0,0],"attrs":{"value":"1"}},
                {"id":"c1","type":"wiring.probe","pos":[6,0]}
            ],"wires":[
                {"a":{"comp":"c0","pin":"out"},"b":{"comp":"c1","pin":"in"},
                 "points":[[3,1],[6,1]],"name":"OLD"}
            ]}]
        }"#;
        let errs = super::super::load_document(json.as_bytes()).unwrap_err();
        assert!(errs.iter().any(|e| e.message.contains("retired")));
    }
}
