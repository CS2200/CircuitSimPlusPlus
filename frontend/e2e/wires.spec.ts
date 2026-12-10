import { expect, test, type Page } from "@playwright/test";

/**
 * Wire interactions (UI_OVERHAUL §12/§13):
 *  - drag-wiring: press on a pin, sweep, release on a pin → the wire commits
 *    (a drag-release used to commit nothing, leaving the gesture in routing
 *    mode so every later click bent the phantom wire — the reported "clicking
 *    a wire re-routes it" bug);
 *  - the Inspector's wire section: color swatches + a width control that
 *    edits the net's driving component `bitsize` (format-v2 §5.2).
 */

interface CsxDoc {
  circuits: {
    components: { id: string; type: string; attrs?: Record<string, unknown> }[];
    wires: { color?: string; points: [number, number][] }[];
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
    x: box.x + box.width / 2 + (wx - cam.x) * cam.scale,
    y: box.y + box.height / 2 + (wy - cam.y) * cam.scale,
  };
}

async function clickWorld(page: Page, wx: number, wy: number): Promise<void> {
  const p = await world(page, wx, wy);
  await page.mouse.click(p.x, p.y);
}

/** AND at (2.5,1.5), NOT at (11.5,1) — bodies [0,0] and [10,0]. */
async function placeParts(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "NOT", exact: true }).click();
  await clickWorld(page, 11.5, 1);
  await page.keyboard.press("Escape");
}

test("drag-wiring: releasing on the target pin commits the wire", async ({ page }) => {
  await placeParts(page);

  // Press on AND.out (5,2), sweep to NOT.in (10,1), release there.
  const a = await world(page, 5, 2);
  const b = await world(page, 10, 1);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.mouse.up();

  let d = await doc(page);
  expect(d.circuits[0].wires).toHaveLength(1);
  expect(d.circuits[0].wires[0].points[0]).toEqual([5, 2]);
  expect(d.circuits[0].wires[0].points.at(-1)).toEqual([10, 1]);
  const settled = JSON.stringify(d.circuits[0].wires[0].points);

  // Clicking the wire selects it (no re-route, no stray wire)…
  await clickWorld(page, 7.5, 2);
  await expect(page.locator(".inspector-id")).toHaveText("Wire");

  // …and clicking a component afterwards selects THAT component instead of
  // bending the wire (the "even if I click something else it reroutes it" bug).
  await clickWorld(page, 2.5, 1.5);
  await expect(page.locator(".inspector-id")).toHaveText("AND Gate");
  await clickWorld(page, 20, 4);
  d = await doc(page);
  expect(d.circuits[0].wires).toHaveLength(1);
  expect(JSON.stringify(d.circuits[0].wires[0].points)).toBe(settled);
});

test("wire section: color swatch (no manual width)", async ({ page }) => {
  await placeParts(page);

  // Wire AND.out (5,1.5) → NOT.in (10,1); then select it on a segment interior.
  await clickWorld(page, 5, 1.5);
  await clickWorld(page, 10, 1);
  await clickWorld(page, 7.5, 2);
  await expect(page.locator(".inspector-id")).toHaveText("Wire");
  // The load-error messages name wires by document-order index; the Inspector
  // shows that same number when the wire is selected.
  await expect(page.locator(".inspector-type")).toHaveText("#0");
  // A wire has no manual width control — its width is inferred from its parts.
  await expect(page.locator('.bitsize-grid[aria-label="Width (bits)"]')).toHaveCount(0);
  // Its design delay is per drawn path (docs/delay-table.md): the row exists and
  // carries a number (the exact format is the table's business).
  const delayRow = page.locator(".inspector-row").filter({ hasText: "Delay" });
  await expect(delayRow).toBeVisible();
  await expect(delayRow).toContainText(/[0-9]/);

  // Color: a swatch sets the wire's own color (format-v2 §2 `color`).
  // State/error hues are reserved, so the presets are identity colours only.
  await page.getByRole("button", { name: "Wire color #b478e6" }).click();
  expect((await doc(page)).circuits[0].wires[0].color).toBe("#b478e6");
  // …and "Default" clears it again.
  await page.getByRole("button", { name: "Default color" }).click();
  expect((await doc(page)).circuits[0].wires[0].color).toBeUndefined();
  await page.getByRole("button", { name: "Wire color #4dd0e1" }).click();
});

test("Convert to Tunnels replaces a selected wire's net with a named group", async ({ page }) => {
  await placeParts(page);

  // Wire AND.out (5,1.5) → NOT.in (10,1), then select it on the segment.
  await clickWorld(page, 5, 1.5);
  await clickWorld(page, 10, 1);
  await clickWorld(page, 7.5, 2);
  await expect(page.locator(".inspector-id")).toHaveText("Wire");

  const beforeCamera = await page.evaluate(() =>
    (window as unknown as { __circuitCamera: () => unknown }).__circuitCamera(),
  );
  await page.getByRole("button", { name: "Convert to Tunnels" }).click();
  const dialog = page.getByRole("dialog", { name: "Convert to Tunnels" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Tunnel group name").fill("bus");
  await dialog.getByRole("button", { name: "Convert" }).click();
  await expect(dialog).toBeHidden();

  const c = (await doc(page)).circuits[0];
  const ports = c.components.filter((x) => x.type === "wiring.tunnel");
  expect(ports).toHaveLength(2);
  expect(ports.map((p) => p.attrs?.label)).toEqual(["BUS", "BUS"]);
  // The old copper is gone; the leads and the generated net side remain.
  expect(c.wires.length).toBeGreaterThan(1);
  // One new port is selected, so the group actions are right there.
  await expect(page.locator(".inspector-id")).toHaveText("Tunnel");
  await expect(page.getByRole("button", { name: "Rename all in group…" })).toBeVisible();

  // Colour is a group property: one swatch paints every port, lead and link.
  await page.getByRole("button", { name: "Wire color #4dd0e1" }).click();
  const coloured = (await doc(page)).circuits[0];
  expect(
    coloured.components
      .filter((x) => x.type === "wiring.tunnel")
      .every((x) => x.attrs?.color === "#4dd0e1"),
  ).toBe(true);
  expect(coloured.wires.every((w) => w.color === "#4dd0e1")).toBe(true);

  // Selecting the new port must not frame it: the camera stays put.
  expect(
    await page.evaluate(() =>
      (window as unknown as { __circuitCamera: () => unknown }).__circuitCamera(),
    ),
  ).toEqual(beforeCamera);
});

test("dragging a tunnel onto a pin connects its local side", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 15, 5);
  await page.keyboard.press("Escape");

  const from = await world(page, 13.5, 5);
  const to = await world(page, 3.5, 2);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string }[];
    wires: { a: { comp?: string; pin?: string }; b: { comp?: string; pin?: string } }[];
  };
  const and = c.components.find((x) => x.type === "gate.and");
  const tunnel = c.components.find((x) => x.type === "wiring.tunnel");
  expect(and).toBeDefined();
  expect(tunnel).toBeDefined();
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].a).toMatchObject({ comp: tunnel?.id, pin: "local" });
  expect(c.wires[0].b).toMatchObject({ comp: and?.id, pin: "out" });
});

test("dragging a tunnel onto an OR pin connects its local side", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "OR", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 15, 5);
  await page.keyboard.press("Escape");

  const from = await world(page, 13.5, 5);
  const to = await world(page, 3.5, 2);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string }[];
    wires: { a: { comp?: string; pin?: string }; b: { comp?: string; pin?: string } }[];
  };
  const or = c.components.find((x) => x.type === "gate.or");
  const tunnel = c.components.find((x) => x.type === "wiring.tunnel");
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].a).toMatchObject({ comp: tunnel?.id, pin: "local" });
  expect(c.wires[0].b).toMatchObject({ comp: or?.id, pin: "out" });
});

test("dragging a tunnel onto an OR input uses the release point", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "OR", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 15, 5);
  await page.keyboard.press("Escape");

  const from = await world(page, 13.5, 5);
  const to = await world(page, 0, 1);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string }[];
    wires: { a: { comp?: string; pin?: string }; b: { comp?: string; pin?: string } }[];
  };
  const or = c.components.find((x) => x.type === "gate.or");
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].b).toMatchObject({ comp: or?.id, pin: "in0" });
});

test("a short nudge of a tunnel onto an output pin connects it", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 6, 2); // tag point one cell right of AND.out
  await page.keyboard.press("Escape");

  // A sub-grid-cell drag still moves the part, so it must still connect.
  const from = await world(page, 5.5, 1.5);
  const to = await world(page, 5.2, 2);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string }[];
    wires: { a: { comp?: string; pin?: string }; b: { comp?: string; pin?: string } }[];
  };
  const and = c.components.find((x) => x.type === "gate.and");
  const tunnel = c.components.find((x) => x.type === "wiring.tunnel");
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].a).toMatchObject({ comp: tunnel?.id, pin: "local" });
  expect(c.wires[0].b).toMatchObject({ comp: and?.id, pin: "out" });
});

test("dragging a tunnel that already has a lead re-targets that lead", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "NOT", exact: true }).click();
  await clickWorld(page, 11.5, 1);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 15, 5);
  await page.keyboard.press("Escape");

  // Prepare the port: wire its local point to NOT.in.
  const a = await world(page, 15, 5);
  const b = await world(page, 10, 1);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 10 });
  await page.mouse.up();

  // Now drag it onto AND.out: the existing lead follows the port.
  const from = await world(page, 13.5, 5);
  const to = await world(page, 5, 1.5);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string }[];
    wires: { a: { comp?: string; pin?: string }; b: { comp?: string; pin?: string } }[];
  };
  const and = c.components.find((x) => x.type === "gate.and");
  const not = c.components.find((x) => x.type === "gate.not");
  const tunnel = c.components.find((x) => x.type === "wiring.tunnel");
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].a).toMatchObject({ comp: tunnel?.id, pin: "local" });
  expect(c.wires[0].b).toMatchObject({ comp: and?.id, pin: "out" });
  expect(
    c.wires.some(
      (w) =>
        (w.b.comp === not?.id && w.b.pin === "in") || (w.a.comp === not?.id && w.a.pin === "in"),
    ),
  ).toBe(false);
});

test("a tunnel dropped with its point on an output pin touches it exactly", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 6, 2); // local point starts at (6,2)
  await page.keyboard.press("Escape");

  // Move the body one cell left so the tag point lands exactly on AND.out (5,2).
  // Grab away from the output pin, then let go over empty space: the tag-point
  // match is what connects.
  const from = await world(page, 4.5, 1);
  const to = await world(page, 3.5, 1);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string; pos: [number, number] }[];
    wires: {
      a: { comp?: string; pin?: string };
      b: { comp?: string; pin?: string };
      points: [number, number][];
    }[];
  };
  const and = c.components.find((x) => x.type === "gate.and");
  const tunnel = c.components.find((x) => x.type === "wiring.tunnel");
  expect(tunnel?.pos).toEqual([2, 1]);
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].a).toMatchObject({ comp: tunnel?.id, pin: "local" });
  expect(c.wires[0].b).toMatchObject({ comp: and?.id, pin: "out" });
  // Both ends of the lead are the same point — the tag point IS the pin. The
  // non-degenerate spur that keeps the wire valid points into the tag body.
  expect(c.wires[0].points[0]).toEqual([5, 2]);
  expect(c.wires[0].points.at(-1)).toEqual([5, 2]);
});

test("placing a constant whose output lands on a gate input connects it", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");

  // Default constant is 3x2: body (-3,0) puts `out` exactly on AND.in0 (0,1).
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /const/i }).click();
  await clickWorld(page, -1.5, 1);
  await page.keyboard.press("Escape");

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string }[];
    wires: { a: { comp?: string; pin?: string }; b: { comp?: string; pin?: string } }[];
  };
  const and = c.components.find((x) => x.type === "gate.and");
  const konst = c.components.find((x) => x.type === "wiring.constant");
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].a).toMatchObject({ comp: konst?.id, pin: "out" });
  expect(c.wires[0].b).toMatchObject({ comp: and?.id, pin: "in0" });
});

test("dragging a constant from the palette onto a gate input connects it", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");

  await page.locator('[data-group="Wiring"]').hover();
  const item = page.locator(".palette-item", { hasText: /const/i });
  const canvas = page.locator("canvas.circuit-canvas");
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("canvas not visible");
  // Drop center (-1.5,1) puts the 3x2 body at (-3,0): `out` lands on AND.in0.
  const target = await world(page, -1.5, 1);
  await item.dragTo(canvas, {
    targetPosition: { x: target.x - box.x, y: target.y - box.y },
  });

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string }[];
    wires: { a: { comp?: string; pin?: string }; b: { comp?: string; pin?: string } }[];
  };
  const and = c.components.find((x) => x.type === "gate.and");
  const konst = c.components.find((x) => x.type === "wiring.constant");
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].a).toMatchObject({ comp: konst?.id, pin: "out" });
  expect(c.wires[0].b).toMatchObject({ comp: and?.id, pin: "in0" });
});

test("lining up two splitters connects every coincident pin pair", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-group="Wiring"]').hover();
  // Left splitter at body (0,0); right one starts at (9,0) and is rotated West.
  await page.locator(".palette-item", { hasText: /split/i }).click();
  await clickWorld(page, 1, 3);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /split/i }).click();
  await clickWorld(page, 10, 3);
  await page.keyboard.press("Escape");
  await page.keyboard.press("r");
  await page.keyboard.press("r");

  // Drag the right splitter left so its taps meet the left splitter's taps.
  const from = await world(page, 10, 3);
  const to = await world(page, 3, 3);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string; pos: [number, number]; rot: string }[];
    wires: unknown[];
  };
  const splitters = c.components.filter((x) => x.type === "wiring.splitter");
  expect(splitters).toHaveLength(2);
  expect(splitters.map((x) => x.pos)).toContainEqual([2, 0]);
  // Both splitters have four taps; West mirrors the right one, so all four
  // rows coincide and each pair gets a lead.
  expect(c.wires).toHaveLength(4);
});

test("dragging a constant so its output meets a gate input connects it", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /const/i }).click();
  await clickWorld(page, 10, 8); // body (9,7), out (12,8)
  await page.keyboard.press("Escape");

  // Move the body to (-3,2): out lands on AND.in1 (0,3), the lower input.
  const from = await world(page, 10, 8);
  const to = await world(page, -2, 3);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 15 });
  await page.mouse.up();

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string; pos: [number, number] }[];
    wires: { a: { comp?: string; pin?: string }; b: { comp?: string; pin?: string } }[];
  };
  const and = c.components.find((x) => x.type === "gate.and");
  const konst = c.components.find((x) => x.type === "wiring.constant");
  expect(konst?.pos).toEqual([-3, 2]);
  expect(c.wires).toHaveLength(1);
  expect(c.wires[0].a).toMatchObject({ comp: konst?.id, pin: "out" });
  expect(c.wires[0].b).toMatchObject({ comp: and?.id, pin: "in1" });
});

test("placing a tunnel does not auto-wire from the placement click", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 5, 1.5); // right on AND.out
  await page.keyboard.press("Escape");

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { type: string; pos: [number, number] }[];
    wires: unknown[];
  };
  const tunnels = c.components.filter((x) => x.type === "wiring.tunnel");
  expect(tunnels).toHaveLength(1);
  expect(c.wires).toHaveLength(0);
  // The tag's point (local pin) is anchored at the clicked grid point, not the
  // body centre; otherwise a 3x2 tag appears two cells off from the pointer.
  expect([tunnels[0].pos[0] + 3, tunnels[0].pos[1] + 1]).toEqual([5, 2]);
});

test("tunnel ports group by label and generated links are structural", async ({ page }) => {
  await page.goto("/");
  // Place two tunnel ports from the Wiring palette.
  await page.locator('[data-group="Wiring"]').hover();
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 0, 0);
  await page.keyboard.press("Escape");
  await page.locator(".palette-item", { hasText: /tunnel/i }).click();
  await clickWorld(page, 10, 0);
  await page.keyboard.press("Escape");

  const docData = () =>
    page.evaluate(
      () =>
        JSON.parse((window as unknown as { __circuitDoc: () => string }).__circuitDoc()) as {
          circuits: {
            components: { id: string; type: string; pos: [number, number] }[];
          }[];
        },
    );
  const placedTunnels = (await docData()).circuits[0].components.filter(
    (x) => x.type === "wiring.tunnel",
  );
  expect(placedTunnels).toHaveLength(2);

  const setLabel = async (comp: { pos: [number, number] }, label: string) => {
    await clickWorld(page, comp.pos[0] + 1, comp.pos[1] + 1);
    const field = page.locator(".inspector-row").filter({ hasText: "Label" }).locator("input");
    await field.fill(label);
    await field.press("Enter");
  };
  await setLabel(placedTunnels[0], "BUS_A");
  await setLabel(placedTunnels[1], "BUS_A");

  const d = await doc(page);
  const c = d.circuits[0] as unknown as {
    components: { id: string; type: string; attrs?: Record<string, unknown> }[];
    wires: {
      a: { comp?: string; pin?: string };
      b: { comp?: string; pin?: string };
      name?: string;
    }[];
  };
  const tunnels = c.components.filter((x) => x.type === "wiring.tunnel");
  expect(tunnels).toHaveLength(2);
  expect(tunnels.map((x) => x.attrs?.label)).toEqual(["BUS_A", "BUS_A"]);
  // The group link is a real pin-to-pin generated wire, and no wire carries a name.
  expect(
    c.wires.some(
      (w) =>
        w.a.comp !== undefined && w.a.pin === "net" && w.b.comp !== undefined && w.b.pin === "net",
    ),
  ).toBe(true);
  expect(c.wires.every((w) => w.name === undefined)).toBe(true);

  // Turn the group plain: ports disappear, copper stays, one undo restores.
  await page.getByRole("button", { name: "Turn group plain" }).click();
  const plain = (await docData()) as unknown as {
    circuits: { components: { type: string }[]; wires: unknown[] }[];
  };
  expect(plain.circuits[0].components.some((x) => x.type === "wiring.tunnel")).toBe(false);
  await page.keyboard.press("Control+z");
  const restored = (await docData()) as unknown as {
    circuits: { components: { type: string }[] }[];
  };
  expect(restored.circuits[0].components.filter((x) => x.type === "wiring.tunnel")).toHaveLength(2);
});
