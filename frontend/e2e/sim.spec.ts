import { expect, test, type Page } from "@playwright/test";
import { expectScreenshot } from "./screenshots";

/**
 * U5 acceptance (mock side): the full sim control loop against the in-page
 * mock core — load, step, run-to-N, play/pause with live cycle telemetry,
 * wire state coloring, and the halt path (floating-read
 * banner + component marker).
 *
 * The dev server picks up `VITE_MOCK_CORE=1` from `.env.development`; the
 * page loads the mock demo circuit (?simdemo=1).
 */

interface SimState {
  loaded: boolean;
  running: boolean;
  cycle: number;
  halted: string | null;
  netCount: number;
}

function simState(page: Page): Promise<SimState> {
  return page.evaluate(() =>
    (window as unknown as { __sim: { state: () => SimState } }).__sim.state(),
  );
}

/** Click a point in world coordinates on the circuit canvas. */
async function clickWorld(
  page: Page,
  wx: number,
  wy: number,
  button: "left" | "right" = "left",
): Promise<void> {
  const box = await page.locator("canvas.circuit-canvas").boundingBox();
  if (box === null) throw new Error("canvas not visible");
  const cam = await page.evaluate(() =>
    (
      window as unknown as { __circuitCamera: () => { x: number; y: number; scale: number } }
    ).__circuitCamera(),
  );
  await page.mouse.click(
    box.x + (wx - cam.x) * cam.scale + box.width / 2,
    box.y + (wy - cam.y) * cam.scale + box.height / 2,
    { button },
  );
}

test.beforeEach(async ({ page }) => {
  // Pin the dark palette: these screenshots validate the classic dark
  // rendering (UI_OVERHAUL §4 — theme-picker coverage lives in the
  // visual/settings specs).
  await page.addInitScript(() => localStorage.setItem("csx.theme", "dark"));
  // Freeze the pulsing width-mismatch warning for a deterministic baseline.
  await page.addInitScript(() => localStorage.setItem("csx.pulses", "0"));
  await page.goto("/?simdemo=1");
});

test("U5: full sim control loop over the mock core", async ({ page }) => {
  // First command auto-loads the document into the core; two ticks = one
  // full clock cycle in delay mode (the old "cycle" button is gone).
  await page.getByRole("button", { name: "tick", exact: true }).click();
  await page.getByRole("button", { name: "tick", exact: true }).click();
  await expect
    .poll(() => simState(page), { message: "loaded, one cycle stepped" })
    .toMatchObject({ loaded: true, cycle: 1 });
  await expect(page.locator(".sim-status")).toContainText("cycle 1");

  // (The Watch tab is retired for now — UI_OVERHAUL §11 — so there is no
  // watch-panel value assertion here; the cycle counter is the telemetry.)

  // run-to-cycle-N.
  await page.locator(".sim-runto input").fill("42");
  await page.getByRole("button", { name: "run to" }).click();
  await expect.poll(() => simState(page)).toMatchObject({ cycle: 42 });

  // Play: cycle advances on its own; pause freezes it.
  await page.locator(".sim-play").click();
  await expect.poll(() => simState(page)).toMatchObject({ running: true });
  const before = (await simState(page)).cycle;
  await expect
    .poll(async () => (await simState(page)).cycle, { message: "cycle advances while running" })
    .toBeGreaterThan(before);
  await page.locator(".sim-play").click(); // pause
  await expect.poll(() => simState(page)).toMatchObject({ running: false });
  const frozen = (await simState(page)).cycle;
  await page.waitForTimeout(300);
  expect((await simState(page)).cycle).toBe(frozen);
  // Timing update arrives on pause (the T_obs critical-path button, U7).
  await expect(page.locator(".sim-tobs")).toContainText("T_obs");
});

test("U5: a floating bus is X — consuming it is not itself a halt", async ({ page }) => {
  await page.getByRole("button", { name: "tick", exact: true }).click(); // load + 1 tick (clk high)
  await page.getByRole("button", { name: "tick", exact: true }).click(); // clk falls → bus floats
  await page.evaluate(() => {
    const sim = (
      window as unknown as {
        __sim: { poke: (c: number, p: string, v: object) => Promise<void> };
      }
    ).__sim;
    return sim.poke(5, "consume", { v: "0", x: "0", z: "0" }); // comp 5 = buffer
  });
  // Contract v1.4: the engine never assumes a value. A floating read is `X` and the design
  // carries on, so consuming a floating bus is no longer a *floating-read* halt. (The demo
  // circuit may still pause on its own breakpoint, which is a different reason — hence the
  // assertion is about the reason, not about there being no banner.)
  //
  // The editor's "Stop when a part reads an unknown value" preference turns it into a pause;
  // its end-to-end acceptance lives with the engine tests (crates/core), because this mock
  // core drives a canned trace whose breakpoint fires before the float is read.
  expect((await simState(page)).halted ?? null).not.toBe("floating-read");
});

test("step back rewinds exactly one cycle, then stepping forward resumes", async ({ page }) => {
  await page.goto("/?simdemo=1");
  const tick = page.getByRole("button", { name: "tick", exact: true });
  for (let i = 0; i < 4; i++) await tick.click();
  await expect.poll(() => simState(page)).toMatchObject({ loaded: true, cycle: 2 });

  await page.getByRole("button", { name: "step back" }).click();
  await expect.poll(() => simState(page)).toMatchObject({ loaded: true, cycle: 1 });
  await expect(page.locator(".sim-status")).toContainText("cycle 1");

  await tick.click();
  await tick.click();
  await expect.poll(() => simState(page)).toMatchObject({ loaded: true, cycle: 2 });
});

test("sim shortcuts: Ctrl+J tick, Ctrl+K run/pause, Ctrl+R reset", async ({ page }) => {
  await page.goto("/?simdemo=1");
  // wait for effects (the DEV hook proves the key listeners are attached)
  await page.waitForFunction(() => (window as unknown as { __sim?: unknown }).__sim !== undefined);
  // Ctrl+J loads + steps one tick (clk rises, pc latches — still cycle 0)
  await page.keyboard.press("Control+j");
  await expect.poll(() => simState(page)).toMatchObject({ loaded: true, cycle: 0 });
  await page.keyboard.press("Control+j"); // clk falls
  await expect.poll(() => simState(page)).toMatchObject({ cycle: 1 });
  // Ctrl+K runs until halted/paused; Ctrl+K again pauses.
  await page.keyboard.press("Control+k");
  await expect.poll(() => simState(page)).toMatchObject({ running: true });
  await page.keyboard.press("Control+k");
  await expect.poll(() => simState(page)).toMatchObject({ running: false });
  // Ctrl+R resets to a fresh load (+ autoload toast).
  await page.keyboard.press("Control+r");
  await expect.poll(() => simState(page)).toMatchObject({ loaded: true, cycle: 0 });
  await expect(page.locator(".toast")).toContainText("Reset");
});

test("Ctrl+J while the clock is running force-stops it", async ({ page }) => {
  await page.goto("/?simdemo=1");
  await page.waitForFunction(() => (window as unknown as { __sim?: unknown }).__sim !== undefined);

  // Ctrl+K hands the timeline to the play loop…
  await page.keyboard.press("Control+k");
  await expect.poll(() => simState(page)).toMatchObject({ running: true });

  // …so a bare step would be a no-op. Ctrl+J must stop the clock, not leave it
  // spinning (the reported "Ctrl+J after Ctrl+K did nothing" bug).
  await page.keyboard.press("Control+j");
  await expect.poll(() => simState(page)).toMatchObject({ running: false });
});

test("U5: a geometry-only edit (rotate) does not reboot the simulation", async ({ page }) => {
  await page.goto("/?simdemo=1");
  await page.waitForFunction(() => (window as unknown as { __sim?: unknown }).__sim !== undefined);
  const tick = page.getByRole("button", { name: "tick", exact: true });
  await tick.click();
  await tick.click();
  await expect
    .poll(() => simState(page), { message: "one full cycle stepped" })
    .toMatchObject({ loaded: true, cycle: 1 });
  const before = await simState(page);

  // Select the adder and rotate it: the geometry changes, the netlist does not,
  // so the engine must NOT reload. A reload reboots the sim and drops the cycle
  // counter to 0 — the old "any edit looks like a reset / the clock lights up"
  // bug. (This also pins the decision that `rot` is geometry, not netlist.)
  await clickWorld(page, 24, 3);
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(500); // well past the 140 ms live-resync debounce

  expect((await simState(page)).cycle).toBe(before.cycle);
});

test("U5: structural edits re-sync the engine live (no tick needed)", async ({ page }) => {
  // The mount-time pre-load puts the *empty* untitled document in the engine.
  // A part placed afterwards must appear there on its own — level-triggered
  // values show immediately, without waiting for a command (the stale-engine
  // bug made every command inert and shift-click read "no sim loaded").
  await page.goto("/");
  await page.waitForFunction(() => (window as unknown as { __sim?: unknown }).__sim !== undefined);
  await expect
    .poll(() => simState(page), { message: "empty document pre-loaded" })
    .toMatchObject({ loaded: true, netCount: 0 });

  // Place AND + NOT and wire them — all AFTER the mount pre-load, no command.
  await page.locator('[data-group="Gates"]').click();
  await page.getByRole("button", { name: "AND", exact: true }).click();
  await clickWorld(page, 2.5, 1.5);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "NOT", exact: true }).click();
  await clickWorld(page, 11.5, 1);
  await page.keyboard.press("Escape");
  await clickWorld(page, 5, 2); // AND.out
  await clickWorld(page, 10, 1); // NOT.in

  // The debounced live re-sync reloads the *edited* circuit with no command:
  // the engine paints its nets on its own, at a fresh power-on (cycle 0).
  await expect
    .poll(async () => (await simState(page)).netCount, { message: "nets painted on edit" })
    .toBeGreaterThan(0);
  expect((await simState(page)).cycle).toBe(0); // settled without a tick
});

test("U5: wires render in sim state colors (lit-circuit baseline)", async ({ page }, testInfo) => {
  await page.getByRole("button", { name: "tick", exact: true }).click(); // clk high, bus driven
  await expect.poll(() => simState(page)).toMatchObject({ loaded: true, cycle: 0 });
  await page.waitForTimeout(600); // let propagation pulses expire (deterministic baseline)
  await page.addStyleTag({ content: ".canvas-overlay { display: none }" });
  await expectScreenshot(page.locator(".editor-wrap"), testInfo, "sim-lit.png", {
    maxDiffPixelRatio: 0.02,
  });
});

test("waveform viewer: traces the run's named probes", async ({ page }) => {
  await page.goto("/?simdemo=1");
  const tick = page.getByRole("button", { name: "tick", exact: true });
  await tick.click(); // loads the document into the core
  await tick.click();
  await tick.click(); // cycle 2

  await page.keyboard.press("Control+Alt+w");

  await expect(page.locator(".wave-view")).toBeVisible();
  // The cursor readout starts at the newest recorded cycle.  It may lag the
  // engine's cycle number, and correctly so: a cycle in which no net changed
  // adds no sample to the trace.
  await expect(page.locator(".wave-bar-text").last()).toHaveText(/^cycle \d+$/);
  const rows = async (): Promise<number> =>
    Number(
      /(\d+) rows?/.exec(await page.locator(".wave-bar-text").first().innerText())?.[1] ?? "0",
    );
  // The demo has one named probe; probes are the only trace rows.
  await expect.poll(rows, { message: "the named probe is traced" }).toBe(1);

  // The sim transport lives in the header, so it still drives the run while the
  // viewer is open — and the trace follows it to the live edge.
  const cycle = async (): Promise<number> =>
    Number(/cycle (\d+)/.exec(await page.locator(".wave-bar-text").last().innerText())?.[1] ?? "0");
  const atOpen = await cycle();
  await page.locator(".sim-runto input").fill("12");
  await page.getByRole("button", { name: "run to" }).click();
  await expect.poll(cycle, { message: "the trace followed the run" }).toBeGreaterThan(atOpen);

  // The scrollbar shows the whole recorded run with the visible window as its
  // thumb; clicking the track moves the window (and drops Follow).
  const thumb = page.locator(".wave-scrollbar-thumb");
  await expect(thumb).toBeVisible();
  for (let i = 0; i < 4; i++) {
    await page.getByRole("button", { name: "Zoom in", exact: true }).click();
  }
  const thumbStyle = async (): Promise<{ left: number; width: number }> =>
    thumb.evaluate((el) => {
      const s = (el as HTMLElement).style;
      return { left: Number.parseFloat(s.left), width: Number.parseFloat(s.width) };
    });
  expect((await thumbStyle()).width).toBeLessThan(90);
  const thumbBefore = (await thumbStyle()).left;
  const track = await page.locator(".wave-scrollbar").boundingBox();
  if (track === null) throw new Error("no scrollbar track");
  await page.mouse.click(track.x + track.width * 0.1, track.y + track.height / 2);
  await expect
    .poll(async () => (await thumbStyle()).left, { message: "the track click moved the window" })
    .toBeLessThan(thumbBefore);

  // The header button is the toggle: while the viewer is up it offers the way
  // back, and clicking it closes the view — no reaching for the bar's Close.
  const back = page.getByRole("button", { name: "Back to the circuit" });
  await expect(back).toBeVisible();
  await expect(back).toHaveAttribute("aria-pressed", "true");
  await back.click();
  await expect(page.locator(".wave-view")).toHaveCount(0);
  await expect(page.locator("canvas.circuit-canvas")).toBeVisible();
  // …and the same button is the viewer again.
  const again = page.getByRole("button", { name: "Waveform viewer" });
  await expect(again).toBeVisible();
  await again.click();
  await expect(page.locator(".wave-view")).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();
  await expect(page.locator(".wave-view")).toHaveCount(0);
});

test("waveform: one click from the transport or the View menu (§96)", async ({ page }) => {
  // An empty sheet that has never run: the viewer still opens (it loads the
  // circuit itself) and says how to fill it, instead of refusing with a toast.
  await page.goto("/");
  await page.waitForFunction(() => (window as unknown as { __sim?: unknown }).__sim !== undefined);
  await page.getByRole("button", { name: "Waveform viewer" }).click();
  await expect(page.locator(".wave-view")).toBeVisible();
  await expect(page.locator(".wave-empty")).toContainText("probe");
  await page.getByRole("button", { name: "Back to the circuit" }).click();
  await expect(page.locator(".wave-view")).toHaveCount(0);

  // Toggling is synchronous and repeatable. Syncing the circuit *before*
  // flipping the state left a second press's `resync` to re-open the viewer
  // after the user had closed it — the "stuck in the waveform" report.
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Waveform viewer" }).click();
    await expect(page.locator(".wave-view")).toBeVisible();
    await page.getByRole("button", { name: "Back to the circuit" }).click();
    await expect(page.locator(".wave-view")).toHaveCount(0);
  }

  // The View menu carries it too.
  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("menuitem", { name: "Waveform viewer" }).click();
  await expect(page.locator(".wave-view")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".wave-view")).toHaveCount(0);
});

test("an unnamed probe warns about the waveform, not the autograder", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-group="Debugging"]').click();
  await page.locator(".palette-item", { hasText: /probe/i }).click();
  await clickWorld(page, 0, 0);
  await page.keyboard.press("Escape");

  const note = page.locator('[data-note="unnamed-probe"]');
  await expect(note).toContainText("waveform");
  await expect(page.locator(".inspector")).not.toContainText("autograder-addressable");

  await page.getByLabel("Name").fill("probe1");
  await page.getByLabel("Name").press("Enter");
  await expect(note).toHaveCount(0);
});

test("U5: 'Run until…' stops on a watch and reports a stop (contract v1.6)", async ({ page }) => {
  // The dialog lists the *loaded* design's named parts, so load first.
  await page.getByRole("button", { name: "tick", exact: true }).click();
  await expect.poll(() => simState(page)).toMatchObject({ loaded: true });

  await page.getByRole("button", { name: /^Run until/ }).click();
  const dialog = page.getByRole("dialog", { name: "Run until" });
  await expect(dialog).toBeVisible();

  // Stop conditions are probes only: the register `pc` is not offered.
  await dialog.getByLabel("Condition 1 component").click();
  await expect(page.getByRole("option", { name: "pc", exact: true })).toHaveCount(0);
  await page.getByRole("option", { name: "next_pc", exact: true }).click();

  // The "?" beside the condition type opens the explainer table; a click on the
  // type picker dismisses it and opens the list.
  await dialog.getByLabel("Condition 1 help").click();
  const help = page.locator(".run-until-help-pop");
  await expect(help).toBeVisible();
  await expect(help).toContainText("already true counts");

  // The default row watches the probe `next_pc`; ask it to reach a value ahead
  // of the first observed one (the tick that loaded the design already moved).
  await dialog.getByLabel("Condition 1 type").click();
  await expect(help).toHaveCount(0);
  await page.getByRole("option", { name: "reaches", exact: true }).click();
  await dialog.getByLabel("Condition 1 value").fill("10");
  await dialog.getByRole("button", { name: "Run", exact: true }).click();

  // The run stops when `next_pc` becomes 10, and the banner says which condition
  // held.
  await expect
    .poll(() => simState(page), { message: "stopped on the watch" })
    .toMatchObject({ halted: "stop" });
  await expect(page.locator(".sim-banner")).toContainText("next_pc");
});

test("DTA: the Timing tab lists the run's longest paths and replays one", async ({ page }) => {
  // Two ticks = one clock cycle, which loads the mock document.
  const tick = page.getByRole("button", { name: "tick", exact: true });
  await tick.click();
  await tick.click();

  // Run to a cycle so the engine emits `timing_update` (the mock's paths are
  // three chains with distinct delays: 42.5, 21.25, 10.625 ns).
  await page.locator(".sim-runto input").fill("5");
  await page.getByRole("button", { name: "run to" }).click();
  await expect(page.locator(".sim-tobs")).toContainText("T_obs");

  await page.getByRole("tab", { name: /Timing/ }).click();
  const panel = page.locator(".timing-panel");
  const rows = panel.locator(".timing-row");
  await expect(panel).toContainText("Critical paths");
  await expect(rows).toHaveCount(3);
  // Longest settle first, and the chain is in flow order with a real name.
  await expect(rows.first()).toContainText("42.5 ns");
  await expect(rows.first()).toContainText("pc");
  await expect(rows.nth(1)).toContainText("21.25 ns");

  // Clicking a row selects it, turns the canvas highlight on, and replays the
  // flow animation (the T_obs chip shows the highlight is armed).
  await rows.nth(1).click();
  await expect(rows.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".sim-tobs")).toHaveClass(/active/);

  // Ctrl+Alt+P toggles the Timing tab from anywhere.
  await page.keyboard.press("Control+Alt+P");
  await expect(page.getByRole("tab", { name: "Inspector" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // From the waveform the shortcut *opens* the table (the dock was hidden, so
  // toggling it off invisibly would look like a dead key).
  await page.keyboard.press("Control+Alt+W");
  await expect(page.locator(".wave-view")).toBeVisible();
  await page.keyboard.press("Control+Alt+P");
  await expect(page.locator(".wave-view")).toHaveCount(0);
  await expect(page.locator(".timing-panel")).toBeVisible();
});

test("DTA: single-stepping fills the Timing table", async ({ page }) => {
  await page.goto("/?simdemo=1");
  // The first tick loads the circuit and latches the counter; a state-latching
  // tick now reports timing, not only pause/run-to.
  await page.getByRole("button", { name: "tick", exact: true }).click();
  await expect(page.locator(".sim-tobs")).toContainText("T_obs");
  await page.getByRole("tab", { name: /Timing/ }).click();
  await expect(page.locator(".timing-row")).toHaveCount(3);
});
