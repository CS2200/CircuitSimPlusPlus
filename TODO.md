# TODO

> The live backlog is `docs/bugs.md` (tester items, triaged by priority);
> this file is a scratchpad for anything that has not been triaged yet.

- Editor UX checklist [`docs/bugs.md` §4](docs/bugs.md) (2026-11-11 review): 4.1–4.7 done;
  4.8 (splitter bit-ruler visualizer) is parked for later.
- [ ] Visual guide / manual covering every CS++ feature (later). Screenshots and
  short "how to" entries for palette parts, wiring/tunnels, subcircuits, simulation,
  autosave/recovery, and keyboard shortcuts. The lack of a single reference is part
  of why tunnel and copy/paste behaviour kept surprising people.
- [ ] **Turn Tunnel Group Plain** for v13: rebuild the group's full copper component
  (including join-attached local leads) as ordinary wires, one undo step. The format
  and generated topology are in place; the graph rebuild is not.
- [ ] Blinking invalid-group treatment for v13 tunnels (empty label, unpaired port,
  disconnected net side, mixed `bitsize`, net-side wire reaching user copper). The
  model detects the states; the canvas badge is still pending.
