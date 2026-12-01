# Format v13 — tunnels as first-class ports

**Status: proposed design, not implemented.** The current loader is format v12.
This document describes the intended replacement for wire-name-based tunnels.

## 1. Why the format changes

Today a tunnel is a wire with a `name`:

```jsonc
{
  "a": { "comp": "u1", "pin": "out" },
  "b": { "comp": "u2", "pin": "in" },
  "points": [[10, 5], [100, 5]],
  "name": "BUS_A"
}
```

The name is only a label. Same-named wires are **not** electrically joined, and the
editor has no durable notion of a tunnel group. That makes slicing, copying, renaming,
and auto-routing ambiguous, and it permits the same name on two unrelated nets.

Format v13 makes tunnels first-class:

- a tunnel is a real two-pin component, not a magic wire;
- the group label is unique per circuit scope;
- the electrical connection is still made by real wires;
- the editor may generate those wires automatically;
- the saved file contains only ordinary components and wires, so the engine,
  CLI, and autograder need no name-based net merging.

The key invariant:

> **The label is a group identity within one circuit scope. It is not a wire name and
> not a net-merging rule at load time.**

## 2. Scope and uniqueness

A tunnel group is scoped to a **circuit definition**. Circuit instances are independent
copies at runtime: a tunnel `A` inside a buffer definition becomes its own `A` group in
every buffer instance.

- Labels are **trimmed and upper-cased** on input; canonical v13 files store and
  display them in upper case.
- This is deliberate UX: `Wire`, `WIre`, and `wire` all become `WIRE` and are the
  same group. A typo should not silently create a second, disconnected tunnel; the
  editor surfaces the collision instead.
- A label must be non-empty.
- Two tunnel groups with the same upper-cased label **must not** exist in one circuit
  definition. This is a load error in v13.
- The same label may appear in different circuit definitions; those are separate scopes.

This uniqueness is required for auto-routing: with a unique label there is exactly one
group to join or re-link.

## 3. The tunnel port component

New component type:

```jsonc
{
  "id": "c12",
  "type": "wiring.tunnel",
  "pos": [20, 10],
  "attrs": {
    "label": "BUS_A",
    "bitsize": 8,
    "color": "#e5534b"
  }
}
```

Attributes:

| attr      | required | meaning |
|-----------|----------|---------|
| `label`   | yes      | tunnel-group name, unique per circuit scope |
| `bitsize` | no       | width of both pins; default 1 |
| `color`   | no       | optional display colour; generated links inherit it |

Pins:

| pin     | purpose |
|---------|---------|
| `local` | user-facing; the student wires this to the circuit |
| `net`   | hidden infrastructure side; only generated tunnel links attach here |

Both pins have the same width. The component is a **bidirectional, zero-delay,
zero-function pass-through**: electrically its two pins are the same node. It is
not a logic part and contributes no component delay.

The UI must not present `net` as a normal wiring target. Any wire touching a `net`
pin is generated tunnel infrastructure.

The component does not use the ordinary component `name` for the group: component
names remain unique for addressing, while the tunnel label may repeat across
different circuits.

## 4. Generated tunnel network

Ports with the same label in one circuit form a group. Their `net` pins are connected
by generated real wires.

### Two ports

A direct pin-to-pin wire between the two `net` pins.

### Three or more ports

The editor generates one hub wire at the group midpoint and connects every `net` pin
to that hub:

- hub: an ordinary wire with two free endpoints;
- connector: an ordinary wire from a `net` pin to a `join` on the hub;
- all connectors are `pin + join`, never `join + join`.

```jsonc
// generated connector from a tunnel port to the hub
{
  "a": { "comp": "c12", "pin": "net" },
  "b": { "join": { "wire": 47, "segment": 0 } }
}
```

The hub's free ends are electrically open. They are part of the generated network,
must not create “open wire end” warnings, and are shown dashed only while the group
is selected or inspected.

### Generated-link identity

There is no separate wire marker. Generated infrastructure is identified structurally:

- any wire touching a tunnel component's `net` pin is generated;
- any wire connected to that generated subgraph (for example the hub, or a wire
  joined to it) is generated.

User wiring touches only the `local` pin, so it is never mistaken for generated
infrastructure. This is why the second pin exists.

Generated hub/connector wires are saved in the file. The CLI and autograder therefore
see ordinary physical connectivity and need no tunnel-label logic.

## 5. Validation rules

For `wiring.tunnel`:

- `label` is required, non-empty, trimmed, stored upper-case, and unique within its
  circuit;
- `bitsize` is in `1..=32` and both pins have that width;
- the component has exactly the `local` and `net` pins;
- its two pins are electrically joined;
- the component contributes zero delay.

Generated wires use the existing wire rules. No new endpoint type is introduced and
the join–join prohibition remains.

A tunnel group of one port is **load-valid but editor-invalid**: the port itself is a
real component, but the tunnel goes nowhere. The editor marks it invalid and explains
why. A file may contain it; validation does not reject the document solely for an
unpaired tunnel.

The `net` pin must not be exposed as an ordinary wiring target in the editor. The
format validator may accept a hand-written wire on `net`; the editor treats any such
wire as generated infrastructure, not user copper.

## 6. Migration from v12

Format v13 performs a one-time conversion of named wires.

### 6.1 Grouping old named wires

For every circuit definition:

1. Compute the electrical net of each named wire.
2. Group named wires by `(electrical net, label)`.
   - same label and same net → one group;
   - same label on electrically isolated nets → **separate groups**.
3. Assign each group a unique label in the circuit:
   - upper-case every old label first (`Wire` and `WiRe` both become `WIRE`);
   - traverse circuits and wires in document order;
   - the first group keeps the upper-cased label;
   - each later isolated group with a conflicting label gets the first free
     `<LABEL>0`, `<LABEL>1`, … suffix, skipping any label already present.
4. Convert each group to tunnel ports and generated links.

Example: two isolated nets each contain a named wire `WIRE`. The first becomes `WIRE`;
the second becomes `WIRE0`. They do not merge.

### 6.2 Converting a named wire

For each named wire in a group:

- if both endpoints are connectable (a pin or a junction):
  - create a `wiring.tunnel` port adjacent to each endpoint;
  - connect each port's `local` pin to its original endpoint with a short local lead;
  - use the group label on both ports;
  - remove the original named wire;
  - generated group wiring joins the two `net` pins through the tunnel network.
- if an endpoint is free:
  - do not create a tunnel port for the free end;
  - drop the tunnel semantics for the wire: clear the name and leave the wire as an
    ordinary dangling wire;
  - if neither end is connectable, leave the wire entirely plain.
- `color` is moved to the tunnel port(s); generated links inherit it.
- `bitsize` is inferred from the old wire's net (the widest declared pin width on that
  net). If the net has conflicting widths, use the widest and leave the normal mismatch
  warning in place.
- user midpoints are dropped; the generated network is routed automatically.
- wire delay: the conversion removes the old wire and creates a different physical
  path. The shipped tables disable wire delay, so this has no timing effect today.
  If wire delay is enabled, migration can change lengths; document this explicitly.

### 6.3 Auto-created CLK/RST wires

The automatic `CLK` and `RST` named wires are migrated like every other named wire:

- group them by electrical clock/reset net;
- normally each circuit has one `CLK` group and one `RST` group;
- if a circuit has an isolated custom clock or reset net with the same label, that
  group receives the suffix (`CLK0`, `CLK1`, …).

They remain hidden behind the tunnel abstraction. The user sees the same connection;
the implementation changes from one long named wire to tunnel ports plus generated
wiring.

### 6.4 Migration is explicit and versioned

- v13 files have a format version bump.
- Older readers reject v13, so the version bump is mandatory.
- The migration must be deterministic and idempotent.
- A migrated file must never silently merge two electrically isolated old nets.
- The editor may show a one-time preview/diff before saving the migration.

## 7. Editor behaviour

### Placement

- Add **TUNNEL** to the Wiring palette.
- If a pin or wire is selected, placing the tunnel attaches its `local` pin to that
  point with a local lead in the same undo step.
- If nothing is selected, place a floating tunnel port; it is invalid until its
  `local` pin is wired.
- After placement, open the label editor:
  - inline at the port and in the Inspector;
  - no modal prompt;
  - empty labels are invalid until named.

### Grouping and routing

- New label with no existing group → new group.
- New label with an existing group → join the nearest group with that label.
- Group network is regenerated on:
  - port addition/removal;
  - label changes;
  - port movement when the hub geometry needs updating;
  - deletion of a local lead.
- One undo step covers “label change + relink” or “delete port + relink”.

### Rename

- Changing a port's label detaches it from its old group, then finds the nearest group
  with the new label (or creates a new one) and regenerates both groups.
- **Rename All in Net** renames every member of the current connected tunnel group.
  Because labels are unique per scope, this is unambiguous.

### Invalid state

A port is invalid when:

- its label is empty;
- its `local` pin is not wired to the circuit;
- it is the only port in its group.

Show:

- a red tag/badge on the port;
- an Inspector note explaining which condition failed;
- a hover explanation on the canvas.

### Make Plain

**Turn Tunnel Group Plain** collapses the abstraction:

- every generated link/hub for the group remains as real wire;
- every tunnel component is removed;
- each port's local lead is connected through to the generated network;
- the result is ordinary wires with no tunnel label or generated status;
- one undo step.

The resulting topology is the previously generated star/hub network, not necessarily
the original two-endpoint named wire. This is intentional: the user asked to make the
generated wiring plain.

## 8. Wire delay

The two-pin tunnel component contributes **no component delay**. Generated hub and
connector wires are real wires:

- the shipped tables set `wire.num = 0`, so wire length contributes no timing today;
- if wire delay is later enabled, generated network length will count unless a
  separate zero-delay policy is added;
- migration should document that converting a long named wire into tunnel ports plus
  generated wiring can change its physical length.

Permanently removing wire delay remains a separate future decision, not a v13
requirement.

## 9. Engine and tooling work

- Add `wiring.tunnel` to the registry with `local`/`net` pins, label validation, and
  width handling.
- Make the two pins electrically one node without adding a propagation event. This
  may require an internal bidirectional/short component kind rather than an ordinary
  behavioral component.
- Generated hub/connector wires are ordinary wires; no engine name logic.
- Add v13 canonical serialization and migration.
- Update the CLI, autograder, and format validator for v13.
- Update the frontend model, catalog, editor, Inspector, file migration, and tests.

## 10. Acceptance tests

- v12 file with one named wire migrates to two tunnel ports plus generated links.
- v12 file with two electrically isolated named wires of the same label migrates to
  `WIRE` and `WIRE0`; they do not merge.
- Auto CLK/RST wires migrate to groups and keep every register/RAM on the same clock
  and reset nets.
- A named wire with a free endpoint migrates to a plain dangling wire, not a broken
  tunnel.
- Two same-label ports produce a direct `net`-pin wire.
- Three ports produce a hub and pin+join connectors; no join–join wire exists.
- Rename one port re-links old/new groups; Rename All changes one group.
- Unpaired port is visually invalid but load-valid.
- Turn Tunnel Group Plain preserves connectivity and one undo step.
- Copy/paste and save/load preserve groups or regenerate generated links deterministically.
- With wire delay enabled, generated links behave as real wires (or the chosen
  zero-delay policy is explicit and tested).

## 11. Open implementation details

These do not change the format contract but need choices:

- the exact pin geometry and glyph for `wiring.tunnel`;
- whether the hub's generated midpoint is a fixed grid point or recomputed on move;
- the label-editor UI details;
- whether generated hub/links are shown while selected only or always faintly;
- which member's colour wins if a group's ports disagree;
- whether malformed hand-written `net` wires are load errors or treated as generated;
- whether auto CLK/RST groups should collapse duplicate same-net named wires into
  fewer ports during migration (behaviour is preserved either way, but file noise
  differs).
