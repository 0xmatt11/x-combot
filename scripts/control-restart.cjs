#!/usr/bin/env node
"use strict";

/**
 * Wait until the bot unit is inactive, then start it.
 * The only program this runs is the updater service helper, and only is-active / start.
 * It does not restart the machine.
 */

const path = require("node:path");
const { spawnSync } = require("node:child_process");

const helper = process.argv[2] || "";
if (path.basename(helper) !== "xcombot-service-ctl") process.exit(2);

const pollMs = positive(process.env.XCOMBOT_CONTROL_RESTART_POLL_MS, 1000);
const attempts = positive(process.env.XCOMBOT_CONTROL_RESTART_ATTEMPTS, 30);

function positive(raw, fallback) {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  for (let i = 0; i < attempts; i += 1) {
    const probe = spawnSync(helper, ["is-active"], { stdio: "ignore" });
    if (probe.status !== 0) {
      spawnSync(helper, ["start"], { stdio: "ignore" });
      return;
    }
    await sleep(pollMs);
  }
}

main().catch(() => process.exit(1));
