import { describe, expect, it } from "vitest";
import { wireStateDash } from "./wirePatterns";

describe("colorblind wire patterns", () => {
  it("gives each visible state a distinct non-colour encoding", () => {
    expect(wireStateDash("high")).toBeNull(); // solid
    expect(wireStateDash("low")).not.toBeNull(); // dotted
    expect(wireStateDash("z")).not.toBeNull(); // dashed
    expect(wireStateDash("x")).not.toBeNull(); // dash-dot
    expect(wireStateDash("low")).not.toEqual(wireStateDash("z"));
    expect(wireStateDash("z")).not.toEqual(wireStateDash("x"));
  });
});
