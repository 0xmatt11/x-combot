#!/usr/bin/env node
"use strict";

/**
 * Wait until the bot unit is inactive, then start it.
 * The only program this runs is the service helper, directly or via `sudo -n`.
 * It does not restart the machine.
 */

const path = require("node:path");
const { spawnSync } = require("node:child_process");

const pollMs = positive(process.env.XCOMBOT_CONTROL_RESTART_POLL_MS, 1000);
const attempts = positive(process.env.XCOMBOT_CONTROL_RESTART_ATTEMPTS, 30);
const spec = invocation(process.argv);

function positive(raw, fallback) {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

function invocation(argv) {
  const args = argv.slice(2);
  if (args.length === 1 && path.basename(args[0]) === "xcombot-service-ctl") {
    return { bin: args[0], prefix: [] };
  }
  if (
    args.length === 3 &&
    path.basename(args[0]) === "sudo" &&
    args[1] === "-n" &&
    path.basename(args[2]) === "xcombot-service-ctl"
  ) {
    return { bin: args[0], prefix: [args[1], args[2]] };
  }
  process.exit(2);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function run(verb) {
  return spawnSync(spec.bin, [...spec.prefix, verb], { stdio: "ignore" });
}

async function main() {
  for (let i = 0; i < attempts; i += 1) {
    const probe = run("is-active");
    if (probe.status !== 0) {
      run("start");
      return;
    }
    await sleep(pollMs);
  }
}

main().catch(() => process.exit(1));
