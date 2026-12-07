#!/usr/bin/env node
// Run the history-file profiling suite with the gate enabled.
//
//   npm run profile:history
//   HISTORY_PROFILE=full npm run profile:history   # larger scenarios
//
// The test itself lives in src/model/historyProfile.test.ts and is skipped by
// the normal unit suite.

import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const FRONTEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vitest = path.join(FRONTEND, "node_modules", "vitest", "vitest.mjs");

const run = spawnSync(
  process.execPath,
  [vitest, "run", "src/model/historyProfile.test.ts", "--reporter=verbose"],
  {
    cwd: FRONTEND,
    stdio: "inherit",
    env: { ...process.env, HISTORY_PROFILE: process.env.HISTORY_PROFILE ?? "1" },
  },
);

process.exit(run.status ?? 1);
