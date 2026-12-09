/**
 * Group-facing text must not help someone attack the bot.
 * File names, endpoints, ports, config names, dependency versions, and
 * vulnerability details are rejected. The caller substitutes a generic line.
 */

export type GenericCategory =
  | "Security improvements"
  | "Bug fixes and stability improvements"
  | "Performance improvements";

const FILE_EXT = /\.(?:ts|tsx|js|mjs|cjs|sh|json|ya?ml|toml|service|timer|sock|pid|sqlite3?)\b/i;
const PATH_HINT = /(?:^|[\s`'"])(?:\.?\.?\/)?(?:src|scripts|tests|deploy|config|data|logs|node_modules)\//i;
const ENV_NAME = /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b/;
const URL = /https?:\/\//i;
const LOCAL_ADDR = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\b/i;
const PORT_WORD = /\bports?\b/i;
const CVE = /\bCVE-\d{4}-\d+/i;
const ATTACK = /\b(?:vulnerab\w*|exploits?|injections?|traversals?|payloads?|sudo(?:ers)?|systemd|crontab|nftables|iptables|\bufw\b)\b/i;
const SECRET = /\b(?:tokens?|secrets?|passwords?|bearers?|credentials?|api[_ -]?keys?)\b/i;
const LIMIT = /\b(?:rate[- ]limits?|thresholds?|flood_\w*|warn[_ ]limits?)\b/i;
const DOTENV = /\.env\b/i;
const DEP_PIN = /@[~^]?\d+\.\d+/;

export function isPublicSafe(text: string): boolean {
  const checks = [FILE_EXT, PATH_HINT, ENV_NAME, URL, LOCAL_ADDR, PORT_WORD, CVE, ATTACK, SECRET, LIMIT, DOTENV, DEP_PIN];
  return !checks.some((pattern) => pattern.test(text));
}

export function categoryFor(text: string): GenericCategory {
  if (/\b(security|harden(?:ing)?|vulnerab\w*|exploits?|tokens?|secrets?|credentials?|\bauth\b)\b/i.test(text)) {
    return "Security improvements";
  }
  if (/\b(perf(?:ormance)?|faster|latency|speed)\b/i.test(text)) {
    return "Performance improvements";
  }
  return "Bug fixes and stability improvements";
}

/** Drop a public line that repeats an internal note. */
export function withoutInternalLeaks(lines: readonly string[], internalTexts: readonly string[]): string[] {
  const secrets = internalTexts.map((text) => text.trim().toLowerCase()).filter((text) => text.length > 8);
  return lines.filter((line) => {
    const lower = line.toLowerCase();
    return !secrets.some((secret) => lower.includes(secret));
  });
}
