import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withUpdaterToolDirs } from "./xdg-tool-dirs.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = withUpdaterToolDirs(process.env);

// Test hook: print the data dir and exit before Vitest starts.
if (process.env.XCOMBOT_TEST_RUNNER_PROBE === "1") {
  process.stdout.write(`${env.XDG_DATA_HOME ?? ""}\n`);
  process.exit(0);
}

const bin = path.join(root, "node_modules", "vitest", "vitest.mjs");
const child = spawn(process.execPath, [bin, "run", ...process.argv.slice(2)], {
  cwd: process.cwd(),
  env,
  stdio: "inherit",
});

child.once("exit", (code, signal) => {
  if (signal) {
    process.exit(1);
    return;
  }
  process.exit(code ?? 1);
});
child.once("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
