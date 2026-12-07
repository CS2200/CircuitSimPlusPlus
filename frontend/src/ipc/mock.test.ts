import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpcEvents } from "./types";
import type { NetDiffs, SimHalted, SimStatus, TimingUpdate, WireValue } from "./types";
import { createMockCore, mockCore, MOCK_COMP, MOCK_GATE_COUNT, MOCK_NET } from "./mock";
import { getCore } from "./index";

type Mock = ReturnType<typeof createMockCore>;

function lastVal(diffs: NetDiffs[], net: number): WireValue | undefined {
  for (let i = diffs.length - 1; i >= 0; i--) {
    const change = diffs[i].changes.find((c) => c.net === net);
    if (change) return change.val;
  }
  return undefined;
}

describe("mock core (U9)", () => {
  let mock: Mock;
  let diffs: NetDiffs[];
  let statuses: SimStatus[];
  let halts: SimHalted[];
  let timings: TimingUpdate[];

  beforeEach(async () => {
    vi.useFakeTimers();
    mock = createMockCore();
    diffs = [];
    statuses = [];
    halts = [];
    timings = [];
    mock.events.on(IpcEvents.NetDiffs, (p) => diffs.push(p));
    mock.events.on(IpcEvents.SimStatus, (p) => statuses.push(p));
    mock.events.on(IpcEvents.SimHalted, (p) => halts.push(p));
    mock.events.on(IpcEvents.TimingUpdate, (p) => timings.push(p));
    await mock.api.loadCircuit({ path: "demo.csx" });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe("loadCircuit", () => {
    it("returns ok with named components and a net_map covering every net", () => {
      return mock.api.loadCircuit({ path: "demo.csx" }).then((res) => {
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.named).toEqual([
          { name: "pc", kind: "register", comp_id: MOCK_COMP.pc, circuit: "main" },
          { name: "next_pc", kind: "probe", comp_id: MOCK_COMP.nextPcProbe, circuit: "main" },
          { name: "imem", kind: "ram", comp_id: MOCK_COMP.imem, circuit: "main" },
        ]);
        expect(res.net_map).toHaveLength(4 + MOCK_GATE_COUNT);
      });
    });

    it("requires a path or bytes", async () => {
      await expect(mock.api.loadCircuit({})).rejects.toThrow("path or bytes");
    });

    it("applies an embedded memory image (attrs.contents) on load", async () => {
      const csx = JSON.stringify({
        format: "circuitsim-plus-plus",
        version: 4,
        name: "contents",
        settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
        circuits: [
          {
            name: "main",
            components: [
              {
                id: "c0",
                type: "mem.ram",
                pos: [0, 0],
                name: "ram0",
                attrs: { bitsize: 8, depth: 4, contents: "2-2a 7f" },
              },
            ],
            wires: [],
          },
        ],
      });
      const res = await mock.api.loadCircuit({ bytes: new TextEncoder().encode(csx) });
      expect(res.ok).toBe(true);
      const words = await mock.api.memRead("ram0", 0, 4);
      expect(words.slice(0, 3).map((w) => parseInt(w.v, 16))).toEqual([0x2a, 0x2a, 0x7f]);
      // Word 3 is past the image: unknown, not zero (docs/format-v2.md §9).
      expect(words[3].x).toBe("ffffffff");
    });
    it("emits an initial full-state batch so the UI can paint (v1.1: full: true)", () => {
      expect(diffs).toHaveLength(1);
      expect(diffs[0].cycle).toBe(0);
      expect(diffs[0].full).toBe(true); // THE one full batch, at load
      const nets = diffs[0].changes.map((c) => c.net);
      expect(nets).toContain(MOCK_NET.clk);
      expect(nets).toContain(MOCK_NET.pcQ);
      expect(nets).toContain(MOCK_NET.nextPc);
      expect(nets).toContain(MOCK_NET.bus);
      expect(nets).toHaveLength(4 + MOCK_GATE_COUNT);
      // clk is low before the first tick, so the demo bus floats.
      expect(lastVal(diffs, MOCK_NET.bus)).toEqual({ v: "00", x: "00", z: "ff" });
    });

    it("every batch after the initial paint is changed-only (full: false)", async () => {
      diffs.length = 0;
      await mock.api.stepCycles(3);
      expect(diffs.length).toBeGreaterThan(0);
      expect(diffs.every((d) => !d.full)).toBe(true);
    });
  });

  describe("stepping", () => {
    it("stepTick advances a half-cycle: posedge latches the counter", async () => {
      diffs.length = 0;
      await mock.api.stepTick();
      const cycle = Math.max(...diffs.map((d) => d.cycle));
      expect(cycle).toBe(0); // still cycle 0 — a cycle is two ticks
      expect(lastVal(diffs, MOCK_NET.clk)).toEqual({ v: "1", x: "0", z: "0" });
      expect(lastVal(diffs, MOCK_NET.pcQ)).toMatchObject({ v: "00000001" });
      expect(lastVal(diffs, MOCK_NET.nextPc)).toMatchObject({ v: "00000002" });
    });

    it("stepCycles(n) advances exactly n cycles and the counter tracks", async () => {
      diffs.length = 0;
      await mock.api.stepCycles(3);
      expect(Math.max(...diffs.map((d) => d.cycle))).toBe(3);
      expect(lastVal(diffs, MOCK_NET.pcQ)).toMatchObject({ v: "00000003" });
      expect(lastVal(diffs, MOCK_NET.nextPc)).toMatchObject({ v: "00000004" });
      // back to clk low after a whole number of cycles
      expect(lastVal(diffs, MOCK_NET.clk)).toEqual({ v: "0", x: "0", z: "0" });
    });

    it("emits only changed nets", async () => {
      diffs.length = 0;
      await mock.api.stepTick(); // posedge: everything may change
      const between = diffs.length;
      await mock.api.stepTick(); // negedge: pc unchanged → only clk + bus change
      const nets = new Set(diffs.slice(between).flatMap((d) => d.changes.map((c) => c.net)));
      expect([...nets].sort()).toEqual([MOCK_NET.clk, MOCK_NET.bus]);
    });
  });

  describe("timed net batches", () => {
    it("splits each tick into sequential + combinational batches", async () => {
      diffs.length = 0;
      await mock.api.stepTick(); // posedge: state and comb both change
      expect(diffs).toHaveLength(2);
      expect(diffs[0].changes.map((c) => c.net)).toEqual([MOCK_NET.clk, MOCK_NET.pcQ]);
      expect(diffs[1].changes.map((c) => c.net)).not.toContain(MOCK_NET.clk);
    });

    it("stamps every change with `at` (ns since run start, v1.1)", async () => {
      diffs.length = 0;
      await mock.api.stepTick(); // tick 1: posedge
      const seq = diffs[0].changes;
      const comb = diffs[1].changes;
      // Sequential settles at clk→Q (20 ns) into tick 1; the cloud at t_obs.
      expect(seq.every((c) => c.at === 1 * 50 + 20)).toBe(true);
      expect(comb.every((c) => c.at === 1 * 50 + 42.5)).toBe(true);
      await mock.api.stepTick(); // tick 2: negedge — timestamps advance with the run
      const later = diffs.at(-1)!.changes;
      expect(later.every((c) => c.at !== undefined && c.at >= 2 * 50)).toBe(true);
    });
  });

  describe("play/pause", () => {
    it("runs at the requested clock rate and reports status", async () => {
      diffs.length = 0;
      await mock.api.play(100); // 100 cycles/s = 200 ticks/s → 5 ms/tick
      expect(statuses.at(-1)).toMatchObject({ running: true, cycle: 0, eff_hz: 100 });

      await vi.advanceTimersByTimeAsync(1000);
      expect(Math.max(...diffs.map((d) => d.cycle))).toBe(100);
      expect(lastVal(diffs, MOCK_NET.pcQ)).toMatchObject({ v: "00000064" }); // 100

      await mock.api.pause();
      expect(statuses.at(-1)).toMatchObject({ running: false, cycle: 100, eff_hz: 0 });
      expect(timings).toHaveLength(1); // contract: timing_update on pause
    });

    it("emits sim_status roughly once per second while running", async () => {
      await mock.api.play(100);
      statuses.length = 0;
      await vi.advanceTimersByTimeAsync(3000);
      expect(statuses).toHaveLength(3);
      expect(statuses[0]).toMatchObject({ running: true, cycle: 100 });
    });

    it("stops emitting when paused", async () => {
      await mock.api.play(100);
      await mock.api.pause();
      diffs.length = 0;
      await vi.advanceTimersByTimeAsync(2000);
      expect(diffs).toHaveLength(0);
    });

    it("high rates burst many cycles per interval (perf-test shape)", async () => {
      diffs.length = 0;
      await mock.api.play(1_000_000);
      await vi.advanceTimersByTimeAsync(4); // one clamped interval
      expect(diffs.length).toBeGreaterThan(1000);
      expect(Math.max(...diffs.map((d) => d.cycle))).toBe(4000);
      await mock.api.pause();
    });
  });

  describe("runUntil", () => {
    it("advances to the target cycle and emits a timing update (v1.1 shapes)", async () => {
      await mock.api.runUntil(5);
      expect(timings).toHaveLength(1);
      expect(timings[0].t_obs).toBe(42.5);
      expect(timings[0].est_time).toBe(5 * 42.5);
      expect(timings[0].paths).toEqual([
        {
          delay_ns: 42.5,
          segments: [
            {
              circuit: "main",
              comps: [MOCK_COMP.pc, MOCK_COMP.adder, MOCK_COMP.pc],
              delay_ns: 42.5,
            },
          ],
        },
        {
          delay_ns: 21.25,
          segments: [
            {
              circuit: "main",
              comps: [MOCK_COMP.pc, MOCK_COMP.buffer],
              delay_ns: 21.25,
            },
          ],
        },
        {
          delay_ns: 10.625,
          segments: [
            {
              circuit: "main",
              comps: [MOCK_COMP.buffer, MOCK_COMP.pc],
              delay_ns: 10.625,
            },
          ],
        },
      ]);
      expect(lastVal(diffs, MOCK_NET.pcQ)).toMatchObject({ v: "00000005" });
    });

    it("refuses absurd targets instead of hanging", async () => {
      await expect(mock.api.runUntil(100_000_000)).rejects.toThrow("safety cap");
    });
  });

  describe("setWatch (contract v1.6)", () => {
    it("stops with reason 'stop' when a watch holds, and carries on after", async () => {
      await mock.api.setWatch([{ when: "reaches", name: "pc", value: "3" }]);
      await mock.api.stepCycles(10);
      expect(halts).toHaveLength(1);
      expect(halts[0].reason).toBe("stop");
      expect(halts[0].details).toContain("pc");
      // pc becomes 3 at the cycle-2 posedge, so the run stops there.
      expect(halts[0].cycle).toBe(2);
      // A stop is not a fault: the next run continues (and the watch is spent).
      await mock.api.stepCycles(1);
      expect(halts).toHaveLength(1);
    });

    it("'changes' counts transitions; 'is' fires on a level", async () => {
      await mock.api.setWatch([{ when: "changes", name: "pc", count: 3 }]);
      await mock.api.stepCycles(10);
      expect(halts[0]?.reason).toBe("stop");
      expect(halts[0]?.cycle).toBe(3); // the 3rd transition

      halts.length = 0;
      await mock.api.setWatch([{ when: "is", name: "pc", value: "5" }]);
      await mock.api.stepCycles(10);
      expect(halts[0]?.reason).toBe("stop");
      expect(halts[0]?.cycle).toBe(4); // pc becomes 5 at the cycle-4 posedge
    });

    it("a fired watch is spent — it does not fire again", async () => {
      await mock.api.setWatch([{ when: "reaches", name: "pc", value: "2" }]);
      await mock.api.stepCycles(4);
      expect(halts).toHaveLength(1);
      halts.length = 0;
      await mock.api.stepCycles(6);
      expect(halts).toHaveLength(0);
    });

    it("an unknown watch name is an error halt (the engine's setWatch error)", async () => {
      await mock.api.setWatch([{ when: "is", name: "nope", value: "0" }]);
      expect(halts).toHaveLength(1);
      expect(halts[0].reason).toBe("error");
      expect(halts[0].details).toContain("nope");
    });

    it("an empty array clears the watches", async () => {
      await mock.api.setWatch([{ when: "reaches", name: "pc", value: "2" }]);
      await mock.api.setWatch([]);
      await mock.api.stepCycles(5);
      expect(halts).toHaveLength(0);
    });
  });

  describe("memory commands", () => {
    it("memWrite then memRead round-trips", async () => {
      const values: WireValue[] = [
        { v: "0000002a", x: "00000000", z: "00000000" },
        { v: "deadbeef", x: "00000000", z: "00000000" },
      ];
      await mock.api.memWrite("imem", 0x10, values);
      await expect(mock.api.memRead("imem", 0x10, 2)).resolves.toEqual(values);
    });

    it("rejects unknown memory names and out-of-range addresses", async () => {
      await expect(mock.api.memRead("dmem", 0, 1)).rejects.toThrow('no memory named "dmem"');
      await expect(mock.api.memRead("imem", 255, 2)).rejects.toThrow("out of range");
    });
  });

  describe("poke", () => {
    it("forcing the register updates dependent nets immediately", async () => {
      diffs.length = 0;
      await mock.api.poke(MOCK_COMP.pc, "q", { v: "00000040", x: "00000000", z: "00000000" });
      expect(lastVal(diffs, MOCK_NET.pcQ)).toMatchObject({ v: "00000040" });
      expect(lastVal(diffs, MOCK_NET.nextPc)).toMatchObject({ v: "00000041" });
    });

    it("forcing the bus drives the x/z masks through (X rendering demo)", async () => {
      diffs.length = 0;
      await mock.api.poke(MOCK_COMP.buffer, "force", { v: "0f", x: "f0", z: "00" });
      expect(lastVal(diffs, MOCK_NET.bus)).toEqual({ v: "0f", x: "f0", z: "00" });
      await mock.api.poke(MOCK_COMP.buffer, "unforce", { v: "00", x: "00", z: "00" });
      expect(lastVal(diffs, MOCK_NET.bus)).toEqual({ v: "00", x: "00", z: "ff" });
    });

    it("consuming the bus while it floats reads X, and pauses when asked (§4.1)", async () => {
      // clk is low after load → bus is Z. Contract v1.4: that read is `X`, **not** a fault,
      // so the run stops only because the editor's "stop when a part reads an unknown value"
      // preference is on — the halt reason is the same one a fault would report.
      await mock.api.setPauseOnUnknown(true);
      await mock.api.poke(MOCK_COMP.buffer, "consume", { v: "0", x: "0", z: "0" });
      expect(halts).toHaveLength(1);
      expect(halts[0]).toMatchObject({ cycle: 0, reason: "floating-read" });
      expect(halts[0].details).toContain(`comp ${MOCK_COMP.buffer}`);
    });

    it("consuming the bus while driven does not halt", async () => {
      await mock.api.stepTick(); // posedge: clk high → bus driven
      await mock.api.poke(MOCK_COMP.buffer, "consume", { v: "0", x: "0", z: "0" });
      expect(halts).toHaveLength(0);
    });

    it("rejects unknown pokes", async () => {
      await expect(mock.api.poke(999, "q", { v: "0", x: "0", z: "0" })).rejects.toThrow(
        "no pinnable",
      );
    });
  });

  describe("snapshot/resume", () => {
    it("resume restores state and the run repeats deterministically", async () => {
      await mock.api.stepCycles(5);
      const atFive = lastVal(diffs, MOCK_NET.pcQ);
      await mock.api.snapshot("slot-a");
      await mock.api.stepCycles(3);
      await mock.api.resume("slot-a");
      expect(statuses.at(-1)).toMatchObject({ cycle: 5 });
      expect(lastVal(diffs, MOCK_NET.pcQ)).toEqual(atFive);

      diffs.length = 0;
      await mock.api.stepCycles(3);
      expect(lastVal(diffs, MOCK_NET.pcQ)).toMatchObject({ v: "00000008" });
    });

    it("resume repaints with a full batch (v1.1)", async () => {
      await mock.api.snapshot("slot-b");
      diffs.length = 0;
      await mock.api.resume("slot-b");
      expect(diffs).toHaveLength(1);
      expect(diffs[0].full).toBe(true);
      expect(diffs[0].changes).toHaveLength(4 + MOCK_GATE_COUNT);
    });

    it("resume of an unknown path rejects", async () => {
      await expect(mock.api.resume("nope")).rejects.toThrow("no snapshot");
    });
  });

  describe("saveCircuit", () => {
    it("reports ok and records the document", async () => {
      const doc = { format: "circuitsim-plus-plus", version: 2 };
      await expect(mock.api.saveCircuit("/tmp/a.csx", doc)).resolves.toEqual({
        ok: true,
        errors: [],
      });
      expect(mock.api.lastSave).toEqual({ path: "/tmp/a.csx", document: doc });
    });
  });
});

describe("getCore (selection seam)", () => {
  it("returns the mock when VITE_MOCK_CORE=1", () => {
    vi.stubEnv("VITE_MOCK_CORE", "1");
    const core = getCore();
    expect(core.api).toBeDefined();
    expect(core.events).toBeDefined();
    expect(getCore()).toBe(core); // shared app-session instance
  });

  it("returns the Tauri adapter without the mock (U5)", () => {
    vi.stubEnv("VITE_MOCK_CORE", "");
    const core = getCore();
    expect(core.api).toBeDefined();
    expect(core.events).toBeDefined();
    expect(core).not.toBe(mockCore); // the real adapter, not the mock
    expect(getCore()).toBe(core); // cached session instance
  });
});
