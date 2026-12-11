import { describe, expect, it } from "vitest";
import { pinKey, splitPinKey } from "./csx";

describe("pinKey / splitPinKey", () => {
  it("round-trips ordinary ids and pins", () => {
    expect(splitPinKey(pinKey("c1", "out"))).toEqual(["c1", "out"]);
  });

  it("keeps a component id that contains a colon intact", () => {
    expect(splitPinKey(pinKey("clock:main", "in0"))).toEqual(["clock:main", "in0"]);
  });
});
