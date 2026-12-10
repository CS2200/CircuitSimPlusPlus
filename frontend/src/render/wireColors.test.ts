import { describe, expect, it } from "vitest";
import { WIRE_COLOR_PRESETS, isReservedWireColor, wireColorRole } from "./wireColors";

/**
 * Wire-colour ownership: custom colours are identity, while red/amber/blue/
 * green/grey belong to states and diagnostics. Existing files keep rendering
 * a reserved colour, but it flashes (DocScene) and the Inspector offers only
 * identity swatches.
 */
describe("wire colour ownership", () => {
  it("offers only identity colours", () => {
    expect(WIRE_COLOR_PRESETS.length).toBeGreaterThan(0);
    for (const color of WIRE_COLOR_PRESETS) {
      expect(isReservedWireColor(color), color).toBe(false);
    }
  });

  it("reserves the state/error hues, including hand-authored shades", () => {
    for (const color of [
      "#e5534b", // old red preset
      "#f0b43c", // old amber/yellow preset
      "#5a85b3", // Z blue
      "#40dc82", // high green
      "#8a8a8a", // low grey
      "#ff0000", // hand-authored red
      "#ffff00", // hand-authored yellow
      "#0000ff", // hand-authored blue
    ]) {
      expect(isReservedWireColor(color), color).toBe(true);
    }
  });

  it("keeps cyan, purple, and pink as identities", () => {
    for (const color of ["#4dd0e1", "#b478e6", "#f368a0", "#ff85bd"]) {
      expect(isReservedWireColor(color), color).toBe(false);
    }
  });

  it("names the family a reserved colour collides with", () => {
    expect(wireColorRole("#e5534b")).toBe("danger");
    expect(wireColorRole("#f0b43c")).toBe("warning");
    expect(wireColorRole("#5a85b3")).toBe("z");
    expect(wireColorRole("#40dc82")).toBe("high");
    expect(wireColorRole("#8a8a8a")).toBe("low");
    expect(wireColorRole("#b478e6")).toBeNull();
  });
});
