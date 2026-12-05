# Format v13 — tunnels as first-class ports

**Status: implemented.** This is the v13 tunnel-port model. `docs/format-v2.md`
is the normative file-format document; this document explains the tunnel design
and migration in more detail.

Implementation status:

- **Done:** v13 schema, `wiring.tunnel`, netlist short, v12 migration, generated
  links and hidden rendering, tunnel placement, label editing, group relinking, Rename All in Group, **Turn Tunnel Group Plain**,
  invalid-group blinking, copy/paste, and clock/reset defaults.
- **Remaining polish:** visually richer generated-route fallbacks, an inline
  label editor at the port (the Inspector field works today), and optional
  subdued styling for auto control ports.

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
- a non-empty group label identifies one group per circuit scope;
- the electrical connection is still made by real wires;
- the editor may generate those wires automatically;
- the saved file contains only ordinary components and wires, so the engine,
  CLI, and autograder need no name-based net merging.

The key invariant:

> **The label is a group identity within one circuit scope. It is not a wire name and
> not a net-merging rule at load time.**

Wire `name` is retired in v13. A v13 file must not contain it; migration clears it.

## 2. Terms: net, candidate group, tunnel group

Three different things are easy to confuse. They are distinct:

| term | meaning |
|------|---------|
| **electrical net** | A connected component of copper: every pin, wire, and join that is electrically one node. The engine and netlist see nets. |
| **candidate group** | A migration-only pair: `(old electrical net, upper-cased old wire label)`. Old names do not join nets, so this is how v12 named wires are sorted before conversion. |
| **tunnel group** | All tunnel ports in one circuit definition with the same non-empty label. The group joins the local sides of its ports through the generated `net` side. |

A group joins the local sides of its ports. Before the tunnel's pass-through short is
considered, those local sides may be several separate copper regions; the tunnel is
what makes them one electrical net in the compiled circuit. Once compiled, a group is
a labelled subset of that one net. One net can contain more than one group if ordinary
copper connects their local sides.

After migration, a candidate group is usually one old net, because same-label wires on
isolated old nets are split into separate groups with distinct labels.

“Rename All in Net” is therefore the wrong name: the operation acts on a **group**,
not an electrical net. The UI calls it **Rename All in Group**.

## 3. Scope and labels

A tunnel group is scoped to a **circuit definition**. Circuit instances are independent
copies at runtime: a tunnel `A` inside a buffer definition becomes its own `A` group in
every buffer instance.

- Non-empty labels are **trimmed and upper-cased** on input; canonical v13 files store
  and display them in upper case.
- This is deliberate UX: `Wire`, `WIre`, and `wire` all become `WIRE` and are the
  same group. A typo should not silently create a second, disconnected tunnel.
- **An empty label means “no group.”** The port is not connected to any tunnel. Its
  `net` side is expected to be unwired; the port is editor-invalid and blinks like a
  normal unconnected pin. Empty labels do not identify a group.
- A non-empty label **is** the group identity. All ports with that label in one
  circuit definition are members of the same group; multiple ports sharing a label
  are the normal case, not a duplicate-label error.
- Separate groups therefore cannot share a label by construction. Migration is what
  assigns distinct labels to old nets that were previously isolated despite sharing
  a name (§8.2).
- The same label may appear in different circuit definitions; those are separate scopes.

Because a non-empty label identifies exactly one group, auto-routing has exactly one
group to join or re-link.

## 4. The tunnel port component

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
| `label`   | no       | tunnel-group name; empty/omitted means ungrouped |
| `bitsize` | no       | width of both pins; default 1 |
| `color`   | no       | optional display colour; local lead and generated connector inherit it |

Pins:

| pin     | purpose |
|---------|---------|
| `local` | user-facing; the student wires this to the circuit |
| `net`   | hidden infrastructure side; only generated tunnel links attach here |

Both pins have the same width and are `InOut`. The component is a **bidirectional,
zero-delay, zero-function pass-through**: electrically its two pins are the same node.
It is not a logic part and contributes no component delay. The netlist unions the two
pins; no propagation event is emitted.

The UI must not present `net` as a normal wiring target. Any wire touching a `net`
pin is generated tunnel infrastructure.

The component does not use the ordinary component `name` for the group: component
names remain unique for addressing, while the tunnel label may repeat across
different circuits.

## 5. Group semantics

A tunnel group is identified by its **label**. There is exactly one group per
non-empty label per circuit definition. Net-side connectivity is an invariant of a
well-formed group, not a second identity.

A group is well formed when:

- every port has that same non-empty label;
- every port has the same `bitsize`;
- all of its ports' `net` pins are connected together (except a group of one);
- the `net`-side connected component contains only that label's `net` pins and
  generated hub/connector wires;
- no generated wire touches a `local` pin, a pin of a different tunnel, or an
  ordinary component pin.

Failure is editor-invalid, not normally a load error:

- a group of one port (unpaired tunnel);
- a group whose ports are not all net-connected;
- a group whose ports disagree on `bitsize`;
- an empty-label port with a wire on its `net` pin;
- a net-side component containing two labels;
- a net-side wire reaching an ordinary pin or a `local` pin.

The editor marks the affected ports and offers **Turn Tunnel Group Plain** as the
repair. The file remains load-valid so the student can open it and repair it. The
engine and CLI simply see ordinary copper; invalid tunnel grouping does not change
the physical connectivity.

There is no separate duplicate-label load error: multiple ports with the same label
are one group. A malformed file can make that group disconnected or inconsistent on
its `net` side, and that is the editor-invalid case above.

## 6. Generated tunnel network

Ports in one group are connected on their `net` pins by generated real wires.

### Zero or one port

No generated net-side wiring. A single non-empty port is editor-invalid and blinks.
An empty-label port is ungrouped and also blinks.

### Two ports

A direct pin-to-pin wire between the two `net` pins.

### Three or more ports

The editor generates a **pin-anchored backbone** between two member `net` pins and
connects every remaining `net` pin to it:

- hub: an ordinary wire whose two endpoints are two member `net` pins (the first two
  ports in component order);
- connector: an ordinary wire from another `net` pin to a `join` on the hub;
- all connectors are `pin + join`, never `join + join`.

```jsonc
// generated connector from a tunnel port to the hub
{
  "a": { "comp": "c12", "pin": "net" },
  "b": { "join": { "wire": 47, "segment": 0 } }
}
```

A free-ended hub is not used: the netlist resolves a junction by looking through its
parent wire to a pin/free anchor, and a wire with two free ends would make its
connectors unreachable. Anchoring the hub at two member pins keeps it real copper and
keeps every connector resolvable. No generated wire has open ends.

### Generated-link identity

There is no separate wire marker. Generated infrastructure is identified structurally:

- any wire touching a tunnel component's `net` pin is generated;
- any wire connected to that generated subgraph (for example the hub, or a wire
  joined to it) is generated.

User wiring touches only the `local` pin, so it is never mistaken for generated
infrastructure. This is why the second pin exists.

Generated wires obey the normal parent-before-child rule: the hub is written before
the connectors that join it, and every connector that joins a hub references an
earlier wire.

### State transitions

- 0/1 ports: no generated wiring.
- 2 ports: direct wire.
- 3 or more: hub plus connectors.
- Any change that crosses those boundaries deletes the old generated wiring and
  rebuilds it.
- Adding, removing, moving, or renaming a port, and deleting a local lead, regenerate
  the affected group in **one undo step**.

### Routing and persistence

- Generated routes are deterministic but simple. The backbone runs between the first
  two member `net` pins; the remaining connectors target its midpoint. If a connector
  cannot avoid a body, a direct orthogonal route with overlap is acceptable while the
  network is hidden.
- Large control groups (many clock/reset ports) can therefore produce long,
  overlapping generated routes. That is an accepted consequence: the network is
  hidden until selected, and **Turn Tunnel Group Plain** exposes it.
- Generated wires are saved in the file. Load **trusts** the saved generated geometry
  and does not reroute it. Regeneration happens only when the group changes.
- Generated hub/connector wires are ordinary wires. The CLI and autograder therefore
  see ordinary physical connectivity and need no tunnel-label logic.

## 7. Validation rules

For `wiring.tunnel`:

- `label` is optional; omitted or empty means ungrouped;
- a non-empty label is trimmed and stored upper-case; all ports with it are one group;
- `bitsize` is in `1..=32` and both pins have that width;
- the component has exactly the `local` and `net` pins;
- both pins are `InOut`;
- its two pins are electrically joined;
- the component contributes zero delay.

Generated wires use the existing wire rules. No new endpoint type is introduced and
the join–join prohibition remains.

`wire.name` is not part of v13. A v13 document containing it is invalid; migration
clears it from v12 documents.

The editor-invalid group conditions are listed in §5. They do not by themselves reject
the document; the editor marks them and offers the plain-wire repair.

## 8. Migration from v12

Format v13 performs a one-time conversion of named wires. Migration is deterministic,
idempotent, and never silently merges two electrically isolated old nets.

### 8.1 Candidate groups

For every circuit definition:

1. Compute the electrical net of each named wire.
2. Group named wires by `(electrical net, upper-cased label)`.
   - same label and same net → one candidate group;
   - same label on electrically isolated nets → **separate candidate groups**.
3. Convert each candidate group **as a whole**. Never convert one named wire in
   isolation: its old wires may share pins, be join parents, or be join children.
4. Assign each convertible group a unique label in the circuit.

One electrical net can carry several labels; those become separate candidate groups.
Each is converted as a whole, and the plain copper between them (or a cross-group
join) is preserved as ordinary wire.

### 8.2 Label assignment

Upper-case and trim every old label first. Then use two passes so that an existing
suffix label is not stolen:

1. Determine which candidate groups are convertible. Collect the set of their base
   labels as **reserved**.
2. Traverse convertible groups in document order (circuit order, then earliest wire
   index; ties broken by base label).
3. For each group:
   - if its base label is unassigned, it keeps the base label;
   - otherwise choose the first free `<BASE>0`, `<BASE>1`, … that is not in the
     reserved set and not already assigned.

Groups that fall back to plain copper do not reserve or consume labels.

Example: old labels `WIRE`, `WIRE`, and `WIRE0`. The first `WIRE` keeps `WIRE`; the
second cannot take `WIRE0` because that is another group's reserved base label, so it
takes `WIRE1`. The old `WIRE0` group keeps `WIRE0`.

### 8.3 Conversion preconditions and fallback

A candidate group converts only when:

- none of its old wires has a free endpoint anywhere in the group;
- conversion produces at least two distinct ports;
- the group's attachments can all be represented without a join–join wire.

If any condition fails, **fall back to plain copper for the entire candidate group**:

- clear the `name` on all of its old wires;
- keep their geometry and connectivity exactly as ordinary wires;
- do not create ports or generated links for that group;
- report a migration warning.

This is the safe conversion rule for now. Isolated or malformed tunnel cases are
preserved as plain wire rather than rejected.

### 8.4 Converting a group

For each convertible candidate group, convert all of its old named wires together:

- **Pin attachment.** A group wire ending on a pin becomes one port at that pin.
  Deduplicate shared pins: several old wires on the same pin share one port.
- **Join to plain copper.** A group wire ending in a `join` on a wire outside the
  group becomes one port with a short local lead ending in a join on the original
  parent. Deduplicate identical attachment points.
- **Plain branch into the group.** A plain wire ending in a `join` on a group wire
  becomes one port at that tap; re-point the branch's endpoint to the port's `local`
  pin. Several branches at one tap may share the port pin.
- **Join between different groups.** Create a port in each group at that junction and
  connect their `local` pins with a short plain wire. The connection was ordinary
  copper before migration and stays ordinary copper after it.
- **Join within the same group.** Internal; no port, because both sides are removed
  and replaced by the group's `net` wiring.
- **Free endpoint anywhere in the group.** Entire group falls back to plain copper
  (§8.3).

Then:

- remove all of the group's old named wires;
- renumber every `join.wire` reference, keeping parents before children;
- create the generated net-side network for the new ports;
- write one undoable migration step.

### 8.5 Width and color

- `bitsize` is one value for the group: the widest declared pin width on the old
  electrical net. If the net has conflicting widths, use the widest and leave the
  normal mismatch warning in place. If no pin declares a width, use 1.
- Every port in the group uses that width.
- Each port takes the colour of the old wire that produced it. If several old wires
  share a deduplicated attachment point, the first old wire in document order wins.
- Local leads and generated connectors inherit the port colour. The hub stays
  neutral.
- User midpoints and `flip` are dropped; the generated network is routed
  automatically.

### 8.6 Auto-created CLK/RST wires

The automatic `CLK` and `RST` named wires migrate by the same rules:

- group them by electrical clock/reset net;
- normally each circuit has one `CLK` candidate group and one `RST` candidate group;
- several named wires sharing the clock source pin deduplicate to one source port;
- if a circuit has an isolated custom clock or reset net with the same label, the
  normal suffix rule (§8.2) gives the later group `CLK0`, `CLK1`, …; do not assume
  the automatic group keeps `CLK`;
- if the control group has a free endpoint or otherwise cannot convert, it falls
  back to plain copper and keeps its physical control wiring.

They remain behind the tunnel abstraction: the user sees the same connection; the
implementation changes from many long named wires to tunnel ports plus generated
wiring.

After v13, newly placed clocked parts must use the tunnel API, not named wires:

- find the existing clock/reset source (`wiring.clock`/`wiring.reset` at the root, or
  the `CLK`/`RST` `wiring.pin` in a subcircuit);
- find or create the control group's port on that source;
- place a tunnel port at the new part's control pin and add it to that group;
- if a new group is needed, prefer `CLK`/`RST` and fall back to the first free
  `CLK0`/`RST0`, … label;
- do not look up `CLK` by label when migration may have suffixed it; find the group
  by its source connection.

Auto control ports are ordinary tunnel ports. They have no hidden/auto format marker;
the UI may style them, but the format does not distinguish them from other tunnels.
Pasting a clocked part uses the same path.

### 8.7 Versioning

- v13 files have a format version bump.
- Older readers reject v13, so the version bump is mandatory.
- Migration must be deterministic and idempotent.
- A migrated file must never silently merge two electrically isolated old nets.
- The editor may show a one-time preview/diff before saving the migration.

## 9. Editor behaviour

### Placement

- Add **TUNNEL** to the Wiring palette.
- Placing a tunnel creates a floating port; it does **not** auto-create a local
  wire from the placement click or the previously selected pin. The student
  wires the `local` pin deliberately in a separate gesture.
- Moving an unwired tunnel so its local point lands near a pin or wire and
  releasing it creates the local lead to that target, as one undo step with the
  move. A plain placement stays floating; the explicit move is the gesture.
- Moving a tunnel that **already has a local lead** re-targets that lead's far
  end to the pin/wire it is dropped on (instead of adding a second lead), so a
  prepared port can be re-used anywhere.
- Any real component movement counts as a move, including a short sub-grid-cell
  nudge; the drop target is read from both the release point and the tag point.
- Component positions and **every registry pin** are whole grid units, so a
  tunnel can be positioned with its point exactly on a pin. A wire whose two pin
  ends coincide still needs a non-degenerate polyline (the route invariant), so
  it gets a half-cell spur that points **into the tag body**; the component
  paints over it and the tag point itself is the visible contact. The stem is
  only drawn for a short non-coincident lead, in the tag's neutral outline
  colour (not the net's X/high/low state), and the redundant local pin marker is
  hidden so the pennant's point stays sharp. A lead longer than one grid unit is
  ordinary copper and keeps its state colour.
- The tag's point is anchored at the clicked grid intersection (rather than the
  body centre), so placing it is predictable.
- The new port starts with an **empty label**, so it is ungrouped and blinks like an
  unconnected pin until named.
- After placement, open the label editor:
  - inline at the port and in the Inspector;
  - no modal prompt;
  - an empty label remains valid editor state but ungrouped.

### Grouping and routing

- A non-empty label with no existing group → new group.
- A non-empty label with an existing group → join that group. There is exactly one
  group per label, so there is no “nearest” choice.
- The group network is regenerated on:
  - port addition/removal;
  - label changes;
  - port movement when the hub geometry needs updating;
  - deletion of a local lead.
- One undo step covers “label change + relink” or “delete port + relink”.

### Rename

- Changing a port's label detaches it from its old group, then joins the group with
  the new label (or creates a new one) and regenerates both groups.
- Setting the label to empty detaches the port into the ungrouped state.
- **Rename All in Group** renames every member of the current connected tunnel group.
- Assigning a label that already belongs to another group merges the groups. The user
  can rename individual ports afterwards if that was not intended.

### Invalid state

A port or group is invalid when:

- its label is empty (the tunnel belongs to no group);
- its non-empty group has only one port;
- its non-empty group's ports are not all net-connected;
- its group's ports disagree on `bitsize`;
- a net-side component contains two labels;
- a net-side wire reaches an ordinary component pin or a `local` pin;
- its `local` pin is unwired.

Show:

- a blinking hard ring and `!` badge on the port (steady while animation is off);
- an Inspector note explaining which condition failed.

**Turn Tunnel Group Plain** is the standard repair: it removes the tunnel
abstraction and leaves ordinary copper. When a malformed `net`-side component spans
two labels, the repair acts on the entire connected component, not on one label.

### Make Plain

**Turn Tunnel Group Plain** collapses the abstraction:

- remove every tunnel component in the group;
- treat the group's local leads, generated network, and local parent wires at their
  attachments as one connected copper component;
- rebuild that component as ordinary wires, each anchored by a pin or free end;
- it is allowed to split or reroute local parent wires where a local lead was
  attached to a junction;
- it must never emit a join–join wire;
- prune any dangling generated stubs that are no longer needed, so the result does
  not immediately produce open-end warnings;
- preserve connectivity and colour;
- one undo step.

The result is the group's physical network as plain wires, not necessarily the
original named-wire shape or the generated star. This is intentional: the user asked
to make the group plain.

The editor's implementation rebuilds the affected copper component as a plain
**pin-anchored star**: it collects every pin/free terminal on the group's generated
network, local leads, and joined parent wires, removes those wires and the tunnel
ports, and connects the terminals with ordinary wires rooted at a real pin. That is
always representable under the no-join–join rule and preserves the net the tunnel
created; geometry may change.

On a properly up-to-spec net this is always possible, because every valid wire tree is
anchored by pins or free ends. For an invalid or incomplete group, the editor removes
the tunnel components and repairs what it can; if no legal plain representation exists,
it leaves the group unchanged and reports why.

### Copy/paste

- Copying tunnel ports copies their `label`, `bitsize`, and `color`.
- Paste joins the destination group with the same non-empty label; if the destination
  has no such group, a new one is created.
- Generated net-side wires are **not** copied; the destination regenerates them. This
  avoids duplicate hidden hubs.
- A pasted empty-label port stays ungrouped.
- If a label collision joins a group the user did not want, they can shift-select the
  tunnel ports and rename them by hand. Paste never auto-suffixes.

## 10. Wire delay

The two-pin tunnel component contributes **no component delay**. Generated hub and
connector wires are real wires:

- the shipped tables set `wire.num = 0`, so wire length contributes no timing today;
- if wire delay is later enabled, generated network length counts as real wire length;
- migration can change physical length because a long named wire becomes local leads
  plus generated wiring. This is documented rather than compensated.
- there is no zero-delay exemption for generated links.

Permanently removing wire delay remains a separate future decision, not a v13
requirement.

## 11. Engine and tooling work

- Add `wiring.tunnel` to the registry with `local`/`net` `InOut` pins, label
  handling, and width handling.
- Make the two pins electrically one node without adding a propagation event. This
  requires an internal bidirectional/short component kind or an equivalent netlist
  union.
- Remove `wire.name` from the v13 wire model and canonical serialization.
- Generated hub/connector wires are ordinary wires; no engine name logic.
- Add v13 canonical serialization and migration.
- Update the CLI, autograder, and format validator for v13.
- Update the frontend model, catalog, editor, Inspector, file migration, clock
  defaults, clipboard, and tests.

## 12. Acceptance tests

- v12 file with one named wire migrates to two tunnel ports plus generated links.
- v12 file with two electrically isolated named wires of the same label migrates to
  `WIRE` and `WIRE0`; they do not merge.
- Existing `WIRE0` is reserved: two `WIRE` groups become `WIRE` and `WIRE1`.
- Auto CLK/RST wires migrate to groups; several named wires sharing the source pin
  deduplicate to one source port; every register/RAM keeps the same clock/reset net.
- After migration, placing a clocked part creates a tunnel port and joins the source
  group, not a named wire.
- A named wire with a free endpoint causes its whole candidate group to migrate as
  plain dangling copper, not a broken tunnel.
- Named wires sharing a pin or joined to plain branches migrate as one group with
  deduplicated ports; connectivity is preserved and joins are renumbered.
- Two same-label ports produce a direct `net`-pin wire.
- Three ports produce a hub and pin+join connectors; no join–join wire exists.
- Rename one port re-links old/new groups; Rename All in Group changes one group.
- Empty-label port is ungrouped, load-valid, editor-invalid, and blinks.
- Unpaired non-empty port is visually invalid but load-valid.
- Disconnected same-label ports are editor-invalid, not a load error.
- Multiple ports sharing a label are one group, not a duplicate-label error.
- Ports in one group with different `bitsize` are editor-invalid.
- `wire.name` in a v13 file is rejected.
- Turn Tunnel Group Plain preserves connectivity, emits no join–join wire, prunes
  generated stubs, and is one undo step for both pin-attached and join-attached
  groups.
- Copy/paste of tunnel ports joins the destination group and regenerates generated
  links; it does not duplicate hidden hubs.
- With wire delay enabled, generated links behave as real wires.
- Save/load preserves generated geometry and does not reroute it.

## 13. Open implementation details

These do not change the format contract but need choices:

- the exact pin geometry and glyph for `wiring.tunnel`;
- whether the hub's generated midpoint is a fixed grid point or recomputed on move;
- the label-editor UI details;
- whether generated hub/links are shown while selected only or always faintly;
- the exact deterministic fallback route when a connector cannot avoid a body;
- whether auto control ports get a subdued visual style;
- the exact routing of a plain-wire rebuild when Turn Tunnel Group Plain must split a
  local parent wire.
