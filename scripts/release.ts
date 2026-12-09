import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { prepareRelease, suggestBump } from "../src/update/changelog.js";
import { parseChangelog } from "../src/update/changelog.js";
import { coercePackageVersion, type ReleaseBump } from "../src/update/semver.js";

const bump = process.argv[2];
const noGit = process.argv.includes("--no-git");
if (bump !== "major" && bump !== "minor" && bump !== "patch") {
  console.error("Usage: npm run release -- minor|patch");
  console.error("Major bumps are manual: npm run release -- major");
  process.exit(2);
}

const root = process.cwd();
const changelogPath = path.join(root, "CHANGELOG.md");
const packagePath = path.join(root, "package.json");
const markdown = fs.readFileSync(changelogPath, "utf8");
const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8")) as { version?: string };
const current = coercePackageVersion(pkg.version);
const suggested = suggestBump(parseChangelog(markdown));
if (bump !== "major" && bump !== suggested) {
  console.error(
    `Note: Unreleased entries look like a ${suggested} bump. Continuing with ${bump} because that is what you asked for.`,
  );
}

const date = process.env.RELEASE_DATE?.trim() || new Date().toISOString().slice(0, 10);
const prepared = prepareRelease({
  markdown,
  currentVersion: current,
  bump: bump as ReleaseBump,
  date,
});
pkg.version = prepared.version;
fs.writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
fs.writeFileSync(changelogPath, prepared.markdown);
console.log(`Stamped ${prepared.tag}`);

if (noGit) process.exit(0);

execFileSync("git", ["add", "package.json", "CHANGELOG.md"], { stdio: "inherit" });
execFileSync("git", ["commit", "-m", `release: ${prepared.tag}`], { stdio: "inherit" });
execFileSync("git", ["tag", "-a", prepared.tag, "-m", prepared.tag], { stdio: "inherit" });
console.log(`Tagged ${prepared.tag}. Push the commit and the tag when you want the checkout to update.`);
