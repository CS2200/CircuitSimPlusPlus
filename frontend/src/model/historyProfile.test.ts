import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { canonicalJson, reconstructState, serializeJournal } from "./historyFile";
import { decodeHistoryBinary, encodeHistoryBinary } from "./historyBinary";
import { runScenario, type ScenarioOptions } from "./historyScenarios";

/**
 * History-file profiling suite.
 *
 * Run it explicitly (it is skipped in the normal unit suite):
 *
 *   npm run profile:history
 *   HISTORY_PROFILE=full npm run profile:history
 *
 * The generator drives the real CircuitDocument; the numbers below are the
 * inputs for docs/history-file-prototype.md.
 */

const PROFILE = process.env.HISTORY_PROFILE;
const FULL = PROFILE === "full";

interface Metrics {
  name: string;
  scenario: ReturnType<typeof runScenario>;
  journalJsonBytes: number;
  gzipBytes: number;
  brotliBytes: number;
  zstdBytes: number | null;
  blockBytes: number | null;
  fileBytes: number;
  fullSnapshotEstimate: number;
  sampleSnapshotGzipEstimate: number;
  encodeMs: number;
  parseMs: number;
  decompressMs: number;
  reconstructMs: number;
  verifyMs: number;
  verified: number;
  currentBytes: number;
  currentCompressed: number | null;
  openMs: number;
  binaryBytes: number;
  binaryZstdBytes: number | null;
  binaryEncodeMs: number;
  binaryDecodeMs: number;
  sealBlocks: number;
  sealHexBytes: number;
  sealBinaryBytes: number;
  sealMs: number;
}

function hasZstd(): boolean {
  try {
    execFileSync("zstd", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function zstdCompress(input: Buffer, level = 12): Buffer | null {
  try {
    return execFileSync("zstd", ["-q", `-${level}`, "-c"], {
      input,
      maxBuffer: 2 * 1024 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function zstdDecompress(input: Buffer): Buffer | null {
  try {
    return execFileSync("zstd", ["-d", "-q", "-c"], {
      input,
      maxBuffer: 2 * 1024 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/** Simulated SHA-256 block chain: one digest per block, chained from the previous. */
function sealMetrics(
  journal: ReturnType<typeof runScenario>["journal"],
  chunkSize = 128,
): {
  blocks: number;
  hexBytes: number;
  binaryBytes: number;
  ms: number;
} {
  const start = performance.now();
  let prev = "";
  let blocks = 0;
  const add = (value: unknown): void => {
    const text = JSON.stringify(value);
    prev = createHash("sha256").update(prev).update(text).digest("hex");
    blocks++;
  };
  add(journal.base);
  for (let i = 0; i < journal.states.length; i += chunkSize) {
    add(journal.states.slice(i, i + chunkSize));
  }
  add(journal.events);
  if (journal.keyframes !== undefined) add(journal.keyframes);
  return { blocks, hexBytes: blocks * 64, binaryBytes: blocks * 32, ms: performance.now() - start };
}

/** Compress the journal in append-friendly blocks (base, state chunks, events). */
function blockCompressedBytes(
  scenario: ReturnType<typeof runScenario>,
  chunkSize = 128,
): number | null {
  if (!hasZstd()) return null;
  const journal = scenario.journal;
  const parts: string[] = [];
  parts.push(JSON.stringify(journal.base));
  for (let i = 0; i < journal.states.length; i += chunkSize) {
    parts.push(JSON.stringify(journal.states.slice(i, i + chunkSize)));
  }
  parts.push(JSON.stringify(journal.events));
  if (journal.keyframes !== undefined) parts.push(JSON.stringify(journal.keyframes));
  let bytes = 0;
  for (const part of parts) {
    const compressed = zstdCompress(Buffer.from(part));
    if (compressed === null) return null;
    bytes += compressed.length;
  }
  return bytes;
}

function measure(name: string, options: ScenarioOptions): Metrics {
  const scenario = runScenario(name, options);
  const journal = scenario.journal;
  const truth = scenario.truth;

  const encodeStart = performance.now();
  const journalJson = serializeJournal(journal);
  const encodeMs = performance.now() - encodeStart;
  const journalBuffer = Buffer.from(journalJson);

  const binaryStart = performance.now();
  const binary = encodeHistoryBinary(journal);
  const binaryEncodeMs = performance.now() - binaryStart;
  const binaryDecodeStart = performance.now();
  const binaryDecoded = decodeHistoryBinary(binary);
  const binaryDecodeMs = performance.now() - binaryDecodeStart;
  expect(binaryDecoded.states.length).toBe(journal.states.length);
  expect(binaryDecoded.head).toBe(journal.head);
  const binaryZstd = zstdCompress(Buffer.from(binary));

  const gzipBytes = gzipSync(journalBuffer, { level: 9 }).length;
  const brotliBytes = brotliCompressSync(journalBuffer, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 },
  }).length;
  const zstd = zstdCompress(journalBuffer);
  const zstdBytes = zstd?.length ?? null;

  const parseStart = performance.now();
  const parsed = JSON.parse(journalJson) as typeof journal;
  const parseMs = performance.now() - parseStart;
  expect(parsed.states.length).toBe(journal.states.length);

  let decompressMs = 0;
  let fileBytes = journalBuffer.length;
  if (zstd !== null) {
    const filePath = path.join(tmpdir(), `csx-history-${name}.csxh`);
    writeFileSync(filePath, Buffer.concat([Buffer.from("CSXH1\n"), zstd]));
    const stored = readFileSync(filePath);
    const payload = stored.subarray(6);
    const start = performance.now();
    const roundTrip = zstdDecompress(payload);
    decompressMs = performance.now() - start;
    expect(roundTrip === null ? 0 : roundTrip.length).toBe(journalBuffer.length);
    fileBytes = stored.length;
  }

  // Full-snapshot stack comparison: exact when small, sampled when large.
  const sampleEvery = Math.max(1, Math.floor(truth.length / 200));
  const sampled: ReturnType<typeof truth.slice> = [];
  for (let i = 0; i < truth.length; i += sampleEvery) sampled.push(truth[i]);
  const sampledJson = sampled.map((doc) => JSON.stringify(doc));
  const sampledBytes = sampledJson.reduce((n, text) => n + Buffer.byteLength(text), 0);
  const fullSnapshotEstimate = (sampledBytes / Math.max(1, sampled.length)) * truth.length;
  const sampledGzip = gzipSync(Buffer.from(sampledJson.join("\n")), { level: 9 }).length;
  const sampleSnapshotGzipEstimate = (sampledGzip / Math.max(1, sampled.length)) * truth.length;

  // Reconstruct and verify a spread of states (including the initial and head).
  const verifyCount = Math.min(truth.length, 100);
  const step = Math.max(1, Math.floor(truth.length / verifyCount));
  const ids: number[] = [];
  for (let i = 0; i < truth.length; i += step) ids.push(i);
  if ((ids.at(-1) ?? -1) !== journal.head) ids.push(journal.head);
  const startReconstruct = performance.now();
  const rebuilt = ids.map((id) => reconstructState(journal, id));
  const reconstructMs = performance.now() - startReconstruct;
  const startVerify = performance.now();
  for (let i = 0; i < ids.length; i++) {
    const expected = truth[ids[i]];
    expect(expected).toBeDefined();
    if (canonicalJson(rebuilt[i]) !== canonicalJson(expected)) {
      console.log(`state ${ids[i]} mismatch: ${firstDiff(rebuilt[i], expected)}`);
      expect(canonicalJson(rebuilt[i])).toBe(canonicalJson(expected));
    }
  }
  const verifyMs = performance.now() - startVerify;

  // A container can put the current document in its own block so opening the
  // file never decodes the whole timeline.
  const currentDoc = reconstructState(journal, journal.head);
  const currentBuffer = Buffer.from(JSON.stringify(currentDoc));
  const currentCompressed = zstdCompress(currentBuffer);
  let openMs = 0;
  if (currentCompressed !== null) {
    const start = performance.now();
    const raw = zstdDecompress(currentCompressed);
    if (raw !== null) JSON.parse(raw.toString("utf8"));
    openMs = performance.now() - start;
  }

  const seal = sealMetrics(journal);
  return {
    name,
    scenario,
    journalJsonBytes: journalBuffer.length,
    gzipBytes,
    brotliBytes,
    zstdBytes,
    blockBytes: blockCompressedBytes(scenario),
    fileBytes,
    fullSnapshotEstimate,
    sampleSnapshotGzipEstimate,
    encodeMs,
    parseMs,
    decompressMs,
    reconstructMs,
    verifyMs,
    verified: ids.length,
    currentBytes: currentBuffer.length,
    currentCompressed: currentCompressed?.length ?? null,
    openMs,
    binaryBytes: binary.length,
    binaryZstdBytes: binaryZstd?.length ?? null,
    binaryEncodeMs,
    binaryDecodeMs,
    sealBlocks: seal.blocks,
    sealHexBytes: seal.hexBytes,
    sealBinaryBytes: seal.binaryBytes,
    sealMs: seal.ms,
  };
}

/** The first differing path between two JSON values, for a readable failure. */
function firstDiff(a: unknown, b: unknown, path = "$"): string | null {
  if (Object.is(a, b)) return null;
  if (typeof a !== typeof b || a === null || b === null)
    return `${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
  if (typeof a !== "object") return `${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return `${path}: array vs object`;
    if (a.length !== b.length) return `${path}.length: ${a.length} != ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = firstDiff(a[i], b[i], `${path}[${i}]`);
      if (d !== null) return d;
    }
    return null;
  }
  const ar = a as Record<string, unknown>;
  const br = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ar), ...Object.keys(br)]);
  for (const key of keys) {
    const d = firstDiff(ar[key], br[key], `${path}.${key}`);
    if (d !== null) return d;
  }
  return null;
}

function fmtBytes(bytes: number | null): string {
  if (bytes === null) return "n/a";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function report(metrics: Metrics): void {
  const s = metrics.scenario;
  const states = s.journal.states.length;
  const circuits = s.document.circuits[0];
  const avgDiff = s.commits === 0 ? 0 : s.diffMs / s.commits;
  const ratio = s.finalBytes === 0 ? 0 : metrics.fileBytes / s.finalBytes;
  console.log(
    [
      `\n=== ${metrics.name} ===`,
      `steps=${s.steps} commits=${s.commits} states=${states} ` +
        `undo=${s.undos} redo=${s.redos} events=${s.journal.events.length}`,
      `document: ${circuits.components.length} components, ${circuits.wires.length} wires, ` +
        `${fmtBytes(s.finalBytes)}`,
      `record: ${s.elapsedMs.toFixed(0)} ms total, ${avgDiff.toFixed(2)} ms/commit diff`,
      `timeline: ${fmtBytes(metrics.journalJsonBytes)} JSON; ` +
        `gzip ${fmtBytes(metrics.gzipBytes)}; brotli ${fmtBytes(metrics.brotliBytes)}; ` +
        `zstd ${fmtBytes(metrics.zstdBytes)}; blocks ${fmtBytes(metrics.blockBytes)}`,
      `single file: ${fmtBytes(metrics.fileBytes)} (${ratio.toFixed(2)}× the current .csx); ` +
        `${(metrics.fileBytes / Math.max(1, states)).toFixed(0)} B/state`,
      `full snapshots: ${fmtBytes(metrics.fullSnapshotEstimate)} raw, ` +
        `~${fmtBytes(metrics.sampleSnapshotGzipEstimate)} gzip (estimated)`,
      `current block: ${fmtBytes(metrics.currentBytes)} raw, ` +
        `${fmtBytes(metrics.currentCompressed)} zstd; open ${metrics.openMs.toFixed(1)} ms`,
      `binary: ${fmtBytes(metrics.binaryBytes)} raw, ` +
        `${fmtBytes(metrics.binaryZstdBytes)} zstd; ` +
        `encode ${metrics.binaryEncodeMs.toFixed(1)} ms, decode ${metrics.binaryDecodeMs.toFixed(1)} ms`,
      `hash chain: ${metrics.sealBlocks} blocks, ${fmtBytes(metrics.sealBinaryBytes)} binary / ` +
        `${fmtBytes(metrics.sealHexBytes)} hex; ${metrics.sealMs.toFixed(1)} ms to compute`,
      `encode ${metrics.encodeMs.toFixed(1)} ms · parse ${metrics.parseMs.toFixed(1)} ms · ` +
        `decompress ${metrics.decompressMs.toFixed(1)} ms · ` +
        `reconstruct ${metrics.reconstructMs.toFixed(1)} ms for ${metrics.verified} states`,
      `verify ${metrics.verifyMs.toFixed(1)} ms`,
    ].join("\n"),
  );
}

const SCENARIOS: [string, ScenarioOptions][] = FULL
  ? [
      [
        "steady-student",
        { steps: 2000, seed: 0x5eed, maxComponents: 220, maxWires: 600, keyframeEvery: 250 },
      ],
      [
        "undo-heavy",
        { steps: 5000, seed: 0xbad, maxComponents: 140, maxWires: 400, keyframeEvery: 250 },
      ],
      [
        "long-project",
        { steps: 30000, seed: 0xc0de, maxComponents: 800, maxWires: 2200, keyframeEvery: 250 },
      ],
    ]
  : [
      [
        "steady-student",
        { steps: 1200, seed: 0x5eed, maxComponents: 180, maxWires: 500, keyframeEvery: 0 },
      ],
      [
        "steady-keyframed",
        { steps: 1200, seed: 0x5eed, maxComponents: 180, maxWires: 500, keyframeEvery: 100 },
      ],
      [
        "undo-heavy",
        { steps: 2500, seed: 0xbad, maxComponents: 120, maxWires: 350, keyframeEvery: 250 },
      ],
    ];

describe.skipIf(!PROFILE)("history file profiling", () => {
  it(
    "records realistic scenarios and reports size/cost",
    () => {
      for (const [name, options] of SCENARIOS) {
        const metrics = measure(name, options);
        report(metrics);
        expect(metrics.fileBytes).toBeGreaterThan(0);
        expect(metrics.verified).toBeGreaterThan(0);
      }
    },
    FULL ? 600_000 : 180_000,
  );
});
