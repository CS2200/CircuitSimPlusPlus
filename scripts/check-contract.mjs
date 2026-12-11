#!/usr/bin/env node
// Contract and documentation drift gate.
//
// `docs/ipc.md`, `crates/core/src/api.rs` and `frontend/src/ipc/types.ts` are
// one contract in three spellings (README "Conventions for contributors").
// This script fails when the field sets drift, when version constants disagree,
// or when the changelog/workflow files lose an internal link.
//
// It deliberately checks *field names*, not types or docs prose: those are
// validated by the compilers and by review. Run from `node scripts/build.mjs
// check` or directly.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

const failures = [];
const fail = (msg) => failures.push(msg);

// --- IPC field parity --------------------------------------------------------

/** Structs that cross the wire and must match field-for-field. */
const IPC_STRUCTS = [
  "LoadResult",
  "SaveResult",
  "LoadError",
  "NetMapEntry",
  "PinMapEntry",
  "NamedComponent",
  "NetChange",
  "TimingUpdate",
  "TimingPath",
  "SimStatus",
  "SimHalted",
];

function rustFields(source, name) {
  const match = new RegExp(`pub struct ${name}\\s*\\{(.*?)\\n\\}`, "s").exec(source);
  if (match === null) return null;
  return [...match[1].matchAll(/\n\s*pub\s+(\w+)\s*:/g)].map((m) => m[1]);
}

function tsFields(source, name) {
  const match = new RegExp(`export interface ${name}\\s*\\{(.*?)\\n\\}`, "s").exec(source);
  if (match === null) return null;
  const fields = [];
  for (const raw of match[1].split("\n")) {
    const line = raw.split("//")[0].trim();
    if (line === "" || line.startsWith("*") || line.startsWith("/")) continue;
    const m = /^(?:readonly\s+)?(\w+)\??\s*:/.exec(line);
    if (m !== null) fields.push(m[1]);
  }
  return fields;
}

const api = read("crates/core/src/api.rs");
const types = read("frontend/src/ipc/types.ts");
for (const name of IPC_STRUCTS) {
  const rust = rustFields(api, name);
  const ts = tsFields(types, name);
  if (rust === null) {
    fail(`contract: crates/core/src/api.rs has no pub struct ${name}`);
    continue;
  }
  if (ts === null) {
    fail(`contract: frontend/src/ipc/types.ts has no interface ${name}`);
    continue;
  }
  const rs = new Set(rust);
  const tsSet = new Set(ts);
  const missingInTs = [...rs].filter((f) => !tsSet.has(f));
  const missingInRs = [...tsSet].filter((f) => !rs.has(f));
  if (missingInTs.length > 0) {
    fail(`contract: ${name} field(s) in api.rs but not types.ts: ${missingInTs.join(", ")}`);
  }
  if (missingInRs.length > 0) {
    fail(`contract: ${name} field(s) in types.ts but not api.rs: ${missingInRs.join(", ")}`);
  }
}

// The normative doc names every type that crosses the wire.
const ipcDoc = read("docs/ipc.md");
for (const name of IPC_STRUCTS) {
  if (!ipcDoc.includes(name)) fail(`contract: docs/ipc.md never mentions ${name}`);
}

// --- File-format version -----------------------------------------------------

const formatSource = read("crates/core/src/format/mod.rs");
const formatMatch = /pub const FORMAT_VERSION:\s*u32\s*=\s*(\d+);/.exec(formatSource);
if (formatMatch === null) {
  fail("format: crates/core/src/format/mod.rs has no FORMAT_VERSION constant");
} else {
  const version = formatMatch[1];
  const doc = read("docs/format-v2.md");
  if (!new RegExp(`\\bv${version}\\b`).test(doc) || !doc.includes(`"version": ${version}`)) {
    fail(`format: docs/format-v2.md does not state v${version}/"version": ${version}`);
  }
  const csxVersion = /export const CSX_VERSION = (\d+)/.exec(read("frontend/src/model/csx.ts"))?.[1];
  if (csxVersion !== version) {
    fail(`format: frontend CSX_VERSION ${csxVersion ?? "(missing)"} != Rust FORMAT_VERSION ${version}`);
  }
}

// --- Package versions --------------------------------------------------------

const cargoVersion = /^version = "([^"]+)"/m.exec(read("Cargo.toml"))?.[1];
const pkgVersion = JSON.parse(read("frontend/package.json")).version;
const tauriVersion = JSON.parse(read("crates/app/tauri.conf.json")).version;
const versions = { "Cargo.toml": cargoVersion, "frontend/package.json": pkgVersion, "crates/app/tauri.conf.json": tauriVersion };
const distinct = new Set(Object.values(versions).filter((v) => v !== undefined));
if (distinct.size !== 1 || [...distinct][0] === undefined) {
  fail(`version: package versions disagree: ${JSON.stringify(versions)}`);
}

// --- CHANGELOG link definitions ---------------------------------------------

const changelog = read("CHANGELOG.md");
const linkDefs = new Set([...changelog.matchAll(/^\[([^\]]+)\]:\s/gm)].map((m) => m[1]));
for (const m of changelog.matchAll(/^##\s+\[([^\]]+)\]/gm)) {
  if (!linkDefs.has(m[1])) fail(`changelog: "## [${m[1]}]" has no link definition`);
}

// --- Rust toolchain ----------------------------------------------------------

const channel = /^channel = "([^"]+)"/m.exec(read("rust-toolchain.toml"))?.[1];
if (channel === undefined || channel === "stable") {
  fail("toolchain: rust-toolchain.toml must pin a concrete channel, not stable");
} else {
  for (const file of ["backend.yml", "frontend.yml", "release.yml"]) {
    const text = read(`.github/workflows/${file}`);
    for (const m of text.matchAll(/dtolnay\/rust-toolchain@([\w.]+)/g)) {
      if (m[1] !== channel) {
        fail(`toolchain: ${file} uses Rust ${m[1]} but rust-toolchain.toml pins ${channel}`);
      }
    }
  }
}

// --- Playwright image tag ----------------------------------------------------

const workflowFiles = ["frontend.yml", "release.yml"];
const tags = new Set();
for (const file of workflowFiles) {
  const text = read(`.github/workflows/${file}`);
  for (const m of text.matchAll(/mcr\.microsoft\.com\/playwright:(v[\w.-]+)/g)) tags.add(m[1]);
}
if (tags.size > 1) {
  fail(`workflows: Playwright image tags disagree: ${[...tags].join(", ")}`);
}

// --- Report ------------------------------------------------------------------

if (failures.length > 0) {
  console.error("contract check failed:\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("contract check ok: IPC fields, format version, package versions, changelog links, workflow pins");
