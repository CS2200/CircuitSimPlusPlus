import { expect, test, type Page } from "@playwright/test";

/**
 * U3 acceptance: place, wire, junction, drag, delete-branch, undo-all —
 * one continuous interaction flow driven through the real UI (palette +
 * canvas pointer events), asserting on the document JSON after each step.
 *
 * The editor camera starts at world (0,0), scale 16 CSS px per grid unit —
 * world→screen = bbox center + world × 16.
 */

interface CsxDoc {
  circuits: {
    name: string;
    components: {
      id: string;
      type: string;
      pos: [number, number];
      rot?: string;
      namePos?: string;
      attrs?: Record<string, unknown>;
    }[];
    wires: {
      a: unknown;
      b: unknown;
      points: [number, number][];
    }[];
  }[];
}

async function doc(page: Page): Promise<CsxDoc> {
  return page.evaluate(() =>
    JSON.parse((window as unknown as { __circuitDoc: () => string }).__circuitDoc()),
  );
}

async function world(page: Page, wx: number, wy: number): Promise<{ x: number; y: number }> {
  const box = await page.locator("canvas.circuit-canvas").boundingBox();
  if (box === null) throw new Error("canvas not visible");
  const cam = await page.evaluate(() =>
    (
      window as unknown as { __circuitCamera: () => { x: number; y: number; scale: number } }
    ).__circuitCamera(),
  );
  return {
    x: box.x + (wx - cam.x) * cam.scale + box.width / 2,
    y: box.y + (wy - cam.y) * cam.scale + box.height / 2,
  };
}

async function clickWorld(page: Page, wx: number, wy: number): Promise<void> {
  const p = await world(page, wx, wy);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
}

test("U3 acceptance: place, wire, junction, drag, delete-branch, undo-all", async ({ page }) => {
  await page.goto("/");

  // ---- place: AND centered at world (2.5,1.5) → body [0,0] (a 5-wide gate
  // rounds the centered click down); NOT at (11.5,1) → [10,0]. The out pin still
  // lands at (5,2). ----
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "NOT", exact: true }).click();
  await clickWorld(page, 11.5, 1);
  await page.keyboard.press("Escape");

  let d = await doc(page);
  expect(d.circuits[0].components).toHaveLength(2);
  expect(d.circuits[0].components[0]).toMatchObject({ type: "gate.and", pos: [0, 0] });
  expect(d.circuits[0].components[1]).toMatchObject({ type: "gate.not", pos: [10, 0] });
  const [and, not] = d.circuits[0].components.map((c) => c.id);

  // ---- click the AND → Inspector (right dock) → rename + bitsize ----
  const body = await world(page, 2.5, 1.5);
  await page.mouse.click(body.x, body.y);
  await expect(page.locator(".inspector-id")).toHaveText("AND Gate");
  await expect(page.locator(".inspector-type")).toHaveText("c1");
  await page.getByLabel("Name").fill("my-and");
  await page.getByLabel("Name").press("Enter");
  // Bit width is a 1..32 picker grid (UI_OVERHAUL §28).
  await page.locator('.bitsize-grid[aria-label="Bit size"] [data-value="8"]').click();
  d = await doc(page);
  expect(d.circuits[0].components[0]).toMatchObject({ name: "my-and", attrs: { bitsize: 8 } });

  // ---- per-part name side (UI_OVERHAUL §28): the app dropdown writes namePos
  // and OVERLAYS the panel — opening it must not push the rows down (§29) ----
  const sideBtn = page.getByLabel("Label side");
  const sidebar = page.locator(".inspector");
  const heightBefore = await sidebar.evaluate((el) => el.scrollHeight);
  await sideBtn.click();
  await expect(page.getByRole("option", { name: "Below", exact: true })).toBeVisible();
  // Overlay, not inline: the panel's content height is unchanged while open.
  expect(await sidebar.evaluate((el) => el.scrollHeight)).toBe(heightBefore);
  // Portaled inside `.app` (which carries data-accent), so it keeps the chosen
  // accent colour instead of the theme default.
  await expect(page.locator(".app .select-pop")).toHaveCount(1);
  await page.getByRole("option", { name: "Below", exact: true }).click();
  d = await doc(page);
  expect(d.circuits[0].components[0]).toMatchObject({ namePos: "S" });
  // Above is the default, so picking it writes nothing at all.
  await page.getByLabel("Label side").click();
  await page.getByRole("option", { name: "Above", exact: true }).click();
  d = await doc(page);
  expect(d.circuits[0].components[0]).not.toHaveProperty("namePos");

  // The Inspector reports the selected part's own cost from the published delay
  // table (docs/delay-table.md) — an AND is 2 ns under MIPS (v9).
  await expect(page.locator(".inspector-row", { hasText: "Delay" })).toContainText("prop 2 ns");

  // ---- wire: AND.out (5,2) → NOT.in (10,1), routed with an escape
  // stub east + a Z jog, entering the input pin from the west ----
  await clickWorld(page, 5, 2);
  await clickWorld(page, 10, 1);
  d = await doc(page);
  expect(d.circuits[0].wires).toHaveLength(1);
  expect(d.circuits[0].wires[0].a).toEqual({ comp: and, pin: "out" });
  expect(d.circuits[0].wires[0].b).toEqual({ comp: not, pin: "in" });
  expect(d.circuits[0].wires[0].points).toEqual([
    [5, 2],
    [9, 2],
    [9, 1],
    [10, 1],
  ]);

  // ---- junction: click NOT.out (13,1), then click wire 0's segment ----
  const [ax, ay] = d.circuits[0].wires[0].points[0];
  const [bx, by] = d.circuits[0].wires[0].points[1];
  await clickWorld(page, 13, 1);
  await clickWorld(page, (ax + bx) / 2, (ay + by) / 2);
  d = await doc(page);
  expect(d.circuits[0].wires).toHaveLength(2);
  expect(d.circuits[0].wires[1].a).toEqual({ comp: not, pin: "out" });
  expect(d.circuits[0].wires[1].b).toEqual({ join: { wire: 0, segment: 0 } });

  // ---- narrow (§65): at a junction BOTH wires sit under the pointer, so the
  // first click grabs the parent (the trap: Delete there took everything).
  // Clicking the same spot again picks the branch under the cursor instead, and
  // Delete takes only that branch — the trunk survives. ----
  const junction: [number, number] = [(ax + bx) / 2, (ay + by) / 2];
  await clickWorld(page, junction[0], junction[1]);
  await clickWorld(page, junction[0], junction[1]);
  await page.keyboard.press("Delete");
  d = await doc(page);
  expect(d.circuits[0].wires).toHaveLength(1);
  expect(d.circuits[0].wires[0].a).toEqual({ comp: and, pin: "out" });
  expect(d.circuits[0].components).toHaveLength(2);

  // ---- drag: move the AND +3 units; the glued wire endpoint follows ----
  const from = await world(page, 2.5, 1.5);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) {
    await page.mouse.move(from.x + i * 8, from.y); // 48px = 3 grid units
  }
  await page.mouse.up();
  d = await doc(page);
  expect(d.circuits[0].components[0].pos).toEqual([3, 0]);
  expect(d.circuits[0].wires[0].points[0]).toEqual([8, 2]);

  // ---- delete-branch: selecting the parent wire + Del cascades to the junction wire ----
  // Click the parent's bend point (corner handles select the wire; the
  // midpoint of the short stub segment is within pin pickup range).
  const bend = d.circuits[0].wires[0].points[1];
  await clickWorld(page, bend[0], bend[1]);
  await page.keyboard.press("Delete");
  d = await doc(page);
  expect(d.circuits[0].wires).toHaveLength(0); // junction child went with its parent
  expect(d.circuits[0].components).toHaveLength(2);

  // ---- undo-all: back to an empty circuit ----
  for (let i = 0; i < 16; i++) {
    d = await doc(page);
    if (d.circuits[0].components.length === 0 && d.circuits[0].wires.length === 0) break;
    await page.keyboard.press("Control+z");
  }
  d = await doc(page);
  expect(d.circuits[0].components).toHaveLength(0);
  expect(d.circuits[0].wires).toHaveLength(0);
});

test("grid edge lines up with the canvas edge (camera aligned to the grid)", async ({ page }) => {
  await page.goto("/?demo=1");
  // The alignment may land a frame later (initial settle), so poll.
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const cam = (
          window as unknown as { __circuitCamera: () => { x: number; y: number; scale: number } }
        ).__circuitCamera();
        const c = document.querySelector("canvas.circuit-canvas") as HTMLCanvasElement;
        const r = c.getBoundingClientRect();
        const leftWorld = cam.x - r.width / 2 / cam.scale;
        const topWorld = cam.y - r.height / 2 / cam.scale;
        const nearInt = (v: number) => Math.abs(v - Math.round(v)) < 0.01;
        return nearInt(leftWorld) && nearInt(topWorld);
      }),
    )
    .toBe(true);
});

test("an unnamed wiring.pin warns that the file will not load", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-group="Wiring"]').click();
  await page.getByRole("button", { name: "INPUT", exact: true }).click();
  const spot = await world(page, 0, 0);
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.press("Escape");
  await expect(page.locator(".inspector-id")).toHaveText("Pin");

  // A new pin arrives named (§99), so there is nothing to warn about yet…
  const note = page.locator('[data-note="unnamed-pin"]');
  await expect(note).toHaveCount(0);
  const name = page.locator(".inspector-row input").first();
  await expect(name).toHaveValue("in0");

  // …but clearing the name brings the warning: the engine fails the whole load
  // on a blank pin name, so say so up front, next to the Name field.
  await name.fill("");
  await name.press("Enter");
  await expect(note).toBeVisible();
  await expect(note).toContainText("Name this pin");

  // Naming it clears the warning.
  await name.fill("req");
  await name.press("Enter");
  await expect(note).toHaveCount(0);
});

test("splitter: hidden names, ranges, and the two totals", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-group="Wiring"]').click();
  await page.getByRole("button", { name: "SPLIT", exact: true }).click();
  const spot = await world(page, 0, 0);
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.press("Escape");
  await expect(page.locator(".inspector-id")).toBeVisible();

  // One row per split (no textarea), and no name field: names are internal
  // wire identities. The two totals are on top.
  await expect(page.locator(".inspector-textarea")).toHaveCount(0);
  await expect(page.locator(".split-name")).toHaveCount(0);
  // Rows are labelled 0-based, matching the bus-bit indices.
  await expect(page.locator(".split-index").first()).toHaveText("Split 0:");
  await expect(page.getByLabel("Bus bits")).toBeVisible();
  await expect(page.getByLabel("Outputs")).toBeVisible();

  // 8 bits / 2 outputs is an even, ascending auto-split.
  await page.getByLabel("Bus bits").fill("8");
  await page.getByLabel("Bus bits").press("Enter");
  await page.getByLabel("Outputs").fill("2");
  await page.getByLabel("Outputs").press("Enter");
  await expect(page.getByLabel("Split 0 bits")).toHaveValue("0-3");
  await expect(page.getByLabel("Split 1 bits")).toHaveValue("4-7");

  // A backwards range parses, and auto-formats back to the same range.
  await page.getByLabel("Split 0 bits").fill("3-0");
  await page.getByLabel("Split 0 bits").press("Enter");
  await expect(page.getByLabel("Split 0 bits")).toHaveValue("3-0");

  const d = await doc(page);
  const split = d.circuits[0].components.find((c) => c.type === "wiring.splitter");
  const splits = split?.attrs?.splits as Record<string, number[]>;
  expect(
    Object.values(splits)
      .flat()
      .sort((a, b) => a - b),
  ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(
    Object.values(splits).some((bits) => JSON.stringify(bits) === JSON.stringify([3, 2, 1, 0])),
  ).toBe(true);

  // Unmapped bus bits are allowed: dropping 4-5 from the second split commits,
  // and they stay out of the file. The width is the explicit `busBits`, so the
  // bus stays 8 bits even though the highest mapped bit is now 7.
  await page.getByLabel("Split 1 bits").fill("6-7");
  await page.getByLabel("Split 1 bits").press("Enter");
  await expect(page.getByLabel("Split 1 bits")).toHaveValue("6-7");
  const gapped = await doc(page);
  const gappedSplit = gapped.circuits[0].components.find((c) => c.type === "wiring.splitter");
  const gappedSplits = gappedSplit?.attrs?.splits as Record<string, number[]>;
  expect(gappedSplit?.attrs?.busBits).toBe(8);
  expect(
    Object.values(gappedSplits)
      .flat()
      .sort((a, b) => a - b),
  ).toEqual([0, 1, 2, 3, 6, 7]);
  await expect(page.getByText("2 unmapped")).toBeVisible();

  // Add split fills the next uncovered run (here the gap at 4-5).
  await page.getByRole("button", { name: "Add split" }).click();
  await expect(page.locator(".split-row")).toHaveCount(3);
});

test("Gates: BUFFER places the tri-state buffer (with an enable pin)", async ({ page }) => {
  await page.goto("/");
  // Gates is the default group; the tile is the renamed Buf → BUFFER.
  await page.getByRole("button", { name: "BUFFER", exact: true }).click();
  const spot = await world(page, 0, 0);
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.press("Escape");
  const d = await doc(page);
  const buf = d.circuits[0].components.find((c) => c.type === "wiring.controlled-buffer");
  expect(buf).toBeTruthy();
  // It carries the bit-width field (the `in`/`out` bus).
  await expect(page.locator(".inspector-id")).toBeVisible();
});

test("multi-selecting same-type parts edits their shared properties", async ({ page }) => {
  await page.goto("/");
  const AND = page.getByRole("button", { name: "AND", exact: true });
  await AND.click();
  const a = await world(page, 0, 0);
  await page.mouse.click(a.x, a.y);
  await page.keyboard.press("Escape");
  await AND.click();
  const b = await world(page, 10, 0);
  await page.mouse.click(b.x, b.y);
  await page.keyboard.press("Escape");

  await page.mouse.click(a.x, a.y);
  await page.locator('.bitsize-grid[aria-label="Bit size"] [data-value="8"]').click();
  await page.keyboard.down("Shift");
  await page.mouse.click(b.x, b.y);
  await page.keyboard.up("Shift");
  await expect(page.locator(".inspector-type")).toHaveText("2 selected");
  await expect(page.locator('.inspector-mixed[data-mixed="true"]')).toBeVisible();
  await page.locator('.bitsize-grid[aria-label="Bit size"] [data-value="8"]').click();
  await expect(page.locator('.inspector-mixed[data-mixed="true"]')).toHaveCount(0);

  const d = await doc(page);
  const gates = d.circuits[0].components.filter((c) => c.type === "gate.and");
  expect(gates).toHaveLength(2);
  expect(gates.every((g) => g.attrs?.bitsize === 8)).toBe(true);
});

test("the bottom zoom slider drives the camera", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(
    () => (window as unknown as { __circuitCamera?: unknown }).__circuitCamera !== undefined,
  );
  const scale = () =>
    page.evaluate(
      () =>
        (window as unknown as { __circuitCamera: () => { scale: number } }).__circuitCamera().scale,
    );
  expect(await scale()).toBeCloseTo(16, 5); // the default fit

  // The slider is log₂(scale): 6 → 64 px/unit, 2 → 4 px/unit.
  const slider = page.getByLabel("Zoom");
  await slider.fill("6");
  await expect.poll(scale).toBeCloseTo(64, 5);
  await slider.fill("2");
  await expect.poll(scale).toBeCloseTo(4, 5);
});

test("the status bar explains how to finish or cancel a wire", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  const spot = await world(page, 2.5, 1.5);
  await page.mouse.click(spot.x, spot.y); // body becomes [0,0]-[5,4]
  await page.keyboard.press("Escape");

  // Clicking a pin starts a wire: the hint appears (it used to change the
  // cursor and nothing else).
  const out = await world(page, 5, 2); // AND.out
  await page.mouse.click(out.x, out.y);
  await expect(page.locator(".app-statusbar")).toContainText("Esc cancel");
  await expect(page.locator(".app-statusbar")).toContainText("plant a bend");

  await page.keyboard.press("Escape");
  await expect(page.locator(".app-statusbar")).not.toContainText("plant a bend");
});

test("palette tooltips name the part, with no gesture boilerplate", async ({ page }) => {
  await page.goto("/");
  // Gates is the default group; BUFFER is the tri-state buffer's tile. The
  // tooltip used to carry "click… Shift-click… R rotates, Esc cancels".
  const tile = page.getByRole("button", { name: "BUFFER", exact: true });
  await expect(tile).toHaveAttribute("title", "Tri-state Buffer");
  await expect(page.getByRole("button", { name: "AND", exact: true })).toHaveAttribute(
    "title",
    "AND Gate",
  );
});

test("clock: Shift+click ticks the sim in place", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => (window as unknown as { __sim?: unknown }).__sim !== undefined);
  await page.locator('[data-group="I/O"]').click();
  await page.getByRole("button", { name: "CLK", exact: true }).click();
  const spot = await world(page, 0, 0);
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.press("Escape");
  await expect(page.locator(".inspector-id")).toBeVisible();
  await expect(page.locator(".app-statusbar")).toContainText("1 selected");

  // Shift+click the clock is consumed as a TICK, not a selection toggle
  // (UI_OVERHAUL §47): the selection must stay put.
  await page.keyboard.down("Shift");
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.up("Shift");
  await expect(page.locator(".app-statusbar")).toContainText("1 selected");
});

test("constant: radix display + double-click jumps into the value", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-group="Wiring"]').click();
  await page.getByRole("button", { name: "CONST", exact: true }).click();
  const spot = await world(page, 0, 0);
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.press("Escape");
  await expect(page.locator(".inspector-id")).toBeVisible();

  const placed = () =>
    doc(page).then((d) => d.circuits[0].components.find((x) => x.type === "wiring.constant"));

  // Double-clicking the constant puts the caret in its value input (UI_OVERHAUL
  // §53). The body is 3x2, centred on the placement click.
  const c0 = await placed();
  const centre = await world(page, c0!.pos[0] + 1.5, c0!.pos[1] + 1);
  await page.mouse.dblclick(centre.x, centre.y);
  await expect(page.getByLabel("Value")).toBeFocused();

  // The base is a 3-button chooser, and the value is typed in that base (§55).
  await page.getByRole("radio", { name: "Bin", exact: true }).click();
  await page.getByLabel("Value").fill("1");
  await page.getByLabel("Value").press("Enter");
  const c = await placed();
  expect(c?.attrs?.radix).toBe("bin");
  expect(c?.attrs?.value).toBe("1");
});

test("breakpoint: places from Debugging and edits its condition", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-group="Debugging"]').click();
  await page.getByRole("button", { name: "Breakpoint", exact: true }).click();
  const spot = await world(page, 0, 0);
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.press("Escape");
  await expect(page.locator(".inspector-id")).toBeVisible();

  const placed = () =>
    doc(page).then((d) => d.circuits[0].components.find((c) => c.type === "debug.breakpoint"));
  expect(await placed()).toBeTruthy();
  // Placed watching for 0 on a one-bit line — the format's defaults, so the
  // body can say what it stops on from the first click (§90).
  expect((await placed())?.attrs).toEqual({ value: "0" });

  // The condition is edited in whichever radix is selected, exactly like a
  // constant's value (§55): decimal in, dec + the digit stored (§90).
  await page.getByRole("radio", { name: "Dec", exact: true }).click();
  await page.getByLabel("Stop when").fill("1");
  await page.getByLabel("Stop when").press("Enter");
  expect((await placed())?.attrs?.radix).toBe("dec");
  expect((await placed())?.attrs?.value).toBe("1");

  // A value the watched line cannot hold is not committed — the same rule the
  // engine enforces at load (format-v2 §4), so a 1-bit breakpoint stays at 1
  // rather than storing a value the file would be rejected for (§90).
  await page.getByLabel("Stop when").fill("5");
  await page.getByLabel("Stop when").press("Enter");
  expect((await placed())?.attrs?.value).toBe("1");
});

test("priority decoder: places from Plexers and edits its line count", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-group="Plexers"]').click();
  await page.getByRole("button", { name: "PRI", exact: true }).click();
  const spot = await world(page, 0, 0);
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.press("Escape");
  await expect(page.locator(".inspector-id")).toBeVisible();

  const placed = () =>
    doc(page).then((d) =>
      d.circuits[0].components.find((c) => c.type === "plexers.priority-decoder"),
    );
  expect(await placed()).toBeTruthy();

  // The line count is a 2..8 field (default 4); editing it writes the attr.
  await page.getByLabel("Input lines").fill("8");
  expect((await placed())?.attrs?.inputBits).toBe(8);
});

test("placement wires a part's clock and reset (one clock source)", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => (window as unknown as { __sim?: unknown }).__sim !== undefined);
  // The palette is a rail of group tabs that reveal their items on hover/focus (not click).
  await page.locator('[data-group="Memory"]').hover();
  await page.locator(".palette-item", { hasText: /reg/i }).first().click();
  const spot = await world(page, 0, 0);
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.press("Escape");

  const doc = JSON.parse(
    await page.evaluate(() => (window as unknown as { __circuitDoc: () => string }).__circuitDoc()),
  ) as {
    circuits: {
      components: { id: string; type: string; name?: string; attrs?: Record<string, unknown> }[];
      wires: { a: { comp: string }; b: { comp: string }; name?: string }[];
    }[];
  };
  const c = doc.circuits[0];
  // The design's clock and reset are source *parts* at the root, not pins: a root
  // CLK/RST pin would have nothing driving it (DESIGN.md §4.3).
  expect(c.components.some((x) => x.type === "wiring.clock")).toBe(true);
  expect(c.components.some((x) => x.type === "wiring.reset")).toBe(true);
  const reg = c.components.find((x) => x.type === "mem.register");
  expect(reg).toBeDefined();
  const mine = c.wires.filter((w) => w.a.comp === reg?.id || w.b.comp === reg?.id);
  expect(mine).toHaveLength(2);
  const labelAt = (w: { a: { comp: string }; b: { comp: string } }) => {
    const other = w.a.comp === reg?.id ? w.b : w.a;
    return c.components.find((x) => x.id === other.comp)?.attrs?.label;
  };
  expect(mine.map(labelAt).sort()).toEqual(["CLK", "RST"]);
});

test("warnings: the status-bar count opens the list, and Go focuses the part", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "NOT", exact: true }).click();
  await clickWorld(page, 11.5, 1);
  await page.keyboard.press("Escape");
  // Wire the AND output into the NOT input: the AND is now "wired up", so its
  // two unconnected inputs become dangling-pin warnings.
  await clickWorld(page, 5, 1.5);
  await clickWorld(page, 10, 1);

  const chip = page.locator(".statusbar-warnings");
  await expect(chip).toContainText("warning");
  await chip.click();

  const panel = page.getByRole("dialog", { name: "Circuit problems" });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Warnings");
  await expect(panel).toContainText("Unconnected input");
  await panel.getByRole("button", { name: "Go" }).first().click();
  await expect(panel).not.toBeVisible();
  await expect(page.locator(".inspector-id")).toHaveText("AND Gate");
});
