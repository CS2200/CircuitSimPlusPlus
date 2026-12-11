import { expect, test, type Page } from "@playwright/test";

/**
 * UI overhaul §2/§9 acceptance: the Settings theme picker (now under
 * File ▸ Settings…) and the title bar's light/dark toggle. Selecting a card
 * applies instantly (data-theme), marks the active card, persists to
 * localStorage, and survives a reload. OLED is the default for a fresh
 * profile.
 */

/** Open the Settings dialog via the top bar's File menu. */
async function openSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings…" }).click();
}

/** Switch to a section of the sectioned settings panel (UI_OVERHAUL §25). */
async function openSection(page: Page, name: string): Promise<void> {
  await page
    .getByRole("dialog", { name: "Settings" })
    .getByRole("tab", { name, exact: true })
    .click();
}

test("Settings: theme picker applies, persists, and survives reload", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "dark"); // fresh default

  await openSettings(page);
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();

  // The active card is marked; pick Light.
  await expect(page.locator('[data-theme-option="dark"]')).toHaveAttribute("aria-checked", "true");
  await page.locator('[data-theme-option="light"]').click();
  await expect(page.locator('[data-theme-option="light"]')).toHaveAttribute("aria-checked", "true");
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => localStorage.getItem("csx.theme"))).toBe("light");

  // Escape closes; the choice survives a reload, and the picker reflects it.
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await page.reload();
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "light");
  await openSettings(page);
  await expect(page.locator('[data-theme-option="light"]')).toHaveAttribute("aria-checked", "true");

  // Accent color applies through data-accent and persists.
  await page.locator('[data-accent-option="violet"]').click();
  await expect(page.locator(".app")).toHaveAttribute("data-accent", "violet");
  expect(await page.evaluate(() => localStorage.getItem("csx.accent"))).toBe("violet");

  // Behavior toggles persist too (pulses off) — they live in the Canvas
  // section of the sectioned panel (UI_OVERHAUL §25).
  await openSection(page, "Canvas");
  await page.getByLabel("Animate signal pulses").uncheck();
  expect(await page.evaluate(() => localStorage.getItem("csx.pulses"))).toBe("0");

  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.locator(".app")).toHaveAttribute("data-accent", "violet");
  await openSettings(page);
  await expect(page.locator('[data-accent-option="violet"]')).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await openSection(page, "Canvas");
  await expect(page.getByLabel("Animate signal pulses")).not.toBeChecked();

  // Reset to defaults restores the shipped appearance.
  await page.getByRole("button", { name: "Reset to defaults" }).click();
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator(".app")).toHaveAttribute("data-accent", "auto");
  await expect(page.getByLabel("Animate signal pulses")).toBeChecked();
});

test("theme: the Settings picker switches themes (the header toggle is gone)", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "dark"); // dark-family default

  // There is ONE way to change the theme — Settings — so the header no longer
  // carries a standalone sun/moon button.
  await expect(page.getByRole("button", { name: /Switch to (light|dark) theme/ })).toHaveCount(0);

  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings…" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.locator('[data-theme-option="light"]').click();
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => localStorage.getItem("csx.theme"))).toBe("light");

  await settings.locator('[data-theme-option="oled"]').click();
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "oled");
});

test("Settings: the 24-hour clock toggle persists (24h is the default)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings…" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Appearance" }).click();

  const toggle = settings.locator(".settings-toggle", { hasText: "24-hour clock" });
  await expect(toggle.locator("input")).toBeChecked();
  await toggle.locator("input").uncheck();
  expect(await page.evaluate(() => localStorage.getItem("csx.time24h"))).toBe("0");
});

test("Settings: the canvas grid overlay toggles and persists", async ({ page }) => {
  await page.goto("/");
  // Off by default (the pref is written on load, so it lands as "0").
  expect(await page.evaluate(() => localStorage.getItem("csx.grid"))).toBe("0");

  const gridToggle = () =>
    page
      .getByRole("dialog", { name: "Settings" })
      .locator(".settings-toggle", { hasText: "Show grid" })
      .locator("input");

  await openSettings(page);
  await openSection(page, "Canvas");
  await expect(gridToggle()).not.toBeChecked();
  await gridToggle().check();
  expect(await page.evaluate(() => localStorage.getItem("csx.grid"))).toBe("1");

  await page.keyboard.press("Escape");
  await page.reload();
  await openSettings(page);
  await openSection(page, "Canvas");
  await expect(gridToggle()).toBeChecked();

  // The toggle must actually REPAINT the canvas (a new draw closure alone did
  // not mark it dirty — the grid never appeared; UI_OVERHAUL §42). An empty
  // sheet shows only the background with the grid off, and background + grid
  // lines with it on.
  await page.keyboard.press("Escape");
  const distinctColors = () =>
    page.evaluate(() => {
      const c = document.querySelector("canvas.circuit-canvas") as HTMLCanvasElement;
      const ctx = c.getContext("2d")!;
      const colors = new Set<string>();
      for (let i = 0; i < 400; i++) {
        const x = Math.floor((((i * 53) % 200) * (c.width - 1)) / 200);
        const y = Math.floor((((i * 97) % 200) * (c.height - 1)) / 200);
        colors.add(Array.from(ctx.getImageData(x, y, 1, 1).data).join(","));
      }
      return colors.size;
    });
  await expect.poll(distinctColors).toBeGreaterThan(1); // grid on → lines visible

  await openSettings(page);
  await openSection(page, "Canvas");
  await gridToggle().uncheck();
  await page.keyboard.press("Escape");
  await expect.poll(distinctColors).toBe(1); // grid off → background only
});

test("Settings: colorblind wire patterns toggle persists", async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => localStorage.getItem("csx.wirePatterns"))).toBe("0");

  const toggle = () =>
    page
      .getByRole("dialog", { name: "Settings" })
      .locator(".settings-toggle", { hasText: "Colorblind wire patterns" })
      .locator("input");

  await openSettings(page);
  await openSection(page, "Canvas");
  await expect(toggle()).not.toBeChecked();
  await toggle().check();
  expect(await page.evaluate(() => localStorage.getItem("csx.wirePatterns"))).toBe("1");

  await page.keyboard.press("Escape");
  await page.reload();
  await openSettings(page);
  await openSection(page, "Canvas");
  await expect(toggle()).toBeChecked();
});

test("Settings: classic controls are on by default and persist", async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => localStorage.getItem("csx.classicNav"))).toBe("1");
  expect(await page.evaluate(() => localStorage.getItem("csx.invertTouchpad"))).toBe("0");
  expect(await page.evaluate(() => localStorage.getItem("csx.invertZoom"))).toBe("0");

  await openSettings(page);
  await openSection(page, "Canvas");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const toggle = dialog
    .locator(".settings-toggle", { hasText: "Enable classic controls" })
    .locator("input");
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(
    dialog.locator(".settings-toggle", { hasText: "Invert touchpad" }).locator("input"),
  ).toBeDisabled();
  await toggle.check();
  expect(await page.evaluate(() => localStorage.getItem("csx.classicNav"))).toBe("1");

  const invertTouchpad = dialog
    .locator(".settings-toggle", { hasText: "Invert touchpad" })
    .locator("input");
  const invertZoom = dialog
    .locator(".settings-toggle", { hasText: "Invert zoom direction" })
    .locator("input");
  await invertTouchpad.check();
  await invertZoom.check();
  expect(await page.evaluate(() => localStorage.getItem("csx.invertTouchpad"))).toBe("1");
  expect(await page.evaluate(() => localStorage.getItem("csx.invertZoom"))).toBe("1");

  await page.keyboard.press("Escape");
  await page.reload();
  await openSettings(page);
  await openSection(page, "Canvas");
  await expect(toggle).toBeChecked();
  await expect(invertTouchpad).toBeChecked();
  await expect(invertZoom).toBeChecked();
});

test("Settings: the panel keeps its size when switching sections", async ({ page }) => {
  await page.goto("/");
  await openSettings(page);
  const card = page.locator(".settings-panel");
  const first = await card.boundingBox();
  expect(first).not.toBeNull();

  // Appearance (tall) → Startup (short): the dialog must not resize (§26).
  await openSection(page, "Startup");
  const second = await card.boundingBox();
  expect(second).not.toBeNull();
  expect(second?.width).toBe(first?.width);
  expect(second?.height).toBe(first?.height);

  // …and it still fits the viewport.
  const view = page.viewportSize();
  expect(first!.height).toBeLessThanOrEqual((view?.height ?? 0) * 0.9);
});

test("Settings: sectioned panel — new themes, accents and editing prefs persist", async ({
  page,
}) => {
  await page.goto("/");
  await openSettings(page);

  // A new theme from the catalogue applies and persists (UI_OVERHAUL §25).
  await page.locator('[data-theme-option="nord"]').click();
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "nord");
  expect(await page.evaluate(() => localStorage.getItem("csx.theme"))).toBe("nord");
  await page.locator('[data-theme-option="dracula"]').click();
  await expect(page.locator(".app")).toHaveAttribute("data-theme", "dracula");

  // A new accent likewise.
  await page.locator('[data-accent-option="cyan"]').click();
  await expect(page.locator(".app")).toHaveAttribute("data-accent", "cyan");

  // Editing prefs seed new parts: 8-bit AND with 4 inputs. The selects are app
  // dropdowns (UI_OVERHAUL §28), so open them and click the option.
  await openSection(page, "Editing");
  await page.getByLabel("Default bit width").click();
  await page.getByRole("option", { name: "8 bits", exact: true }).click();
  await page.getByLabel("Default gate inputs").click();
  await page.getByRole("option", { name: "4 inputs", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "AND", exact: true }).click();
  const box = await page.locator("canvas.circuit-canvas").boundingBox();
  if (box === null) throw new Error("canvas not visible");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const d = (await page.evaluate(() =>
    JSON.parse((window as unknown as { __circuitDoc: () => string }).__circuitDoc()),
  )) as { circuits: { components: { type: string; attrs?: Record<string, unknown> }[] }[] };
  const and = d.circuits[0].components.find((c) => c.type === "gate.and");
  expect(and?.attrs).toMatchObject({ bitsize: 8, inputs: 4 });
  expect(await page.evaluate(() => localStorage.getItem("csx.defaultBits"))).toBe("8");
});

test("Settings: focus enters the dialog, Tab is trapped, Escape restores the trigger", async ({
  page,
}) => {
  await page.goto("/");
  const trigger = page.getByRole("button", { name: "Settings", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();

  // Focus starts inside the card, not on the page behind it.
  const inside = async (): Promise<boolean> =>
    page.evaluate(() => {
      const card = document.querySelector(".settings-panel");
      return card !== null && card.contains(document.activeElement);
    });
  await expect.poll(inside).toBe(true);

  // Shift+Tab from the first control wraps to the last, still inside.
  await page.keyboard.press("Shift+Tab");
  expect(await inside()).toBe(true);

  // Escape closes and returns focus to the gear that opened it.
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
});
