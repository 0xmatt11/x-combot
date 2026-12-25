import fs from "node:fs";
import path from "node:path";
import type { UpdateTrigger } from "./decide.js";

export interface UpdateRequest {
  id: string;
  action: "update-now" | "rollback";
  ref?: string;
  at: string;
  source: "chat" | "cli";
  dryRun?: boolean;
}

export function requestsDir(stateDir: string): string {
  return path.join(stateDir, "requests");
}

export function writeRequest(stateDir: string, request: UpdateRequest): string {
  const dir = requestsDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${request.at.replace(/[:.]/g, "-")}-${request.id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(request)}\n`, { mode: 0o600 });
  return file;
}

/** Read the oldest request. Dry-run must not delete it. */
export function peekNextRequest(stateDir: string): UpdateRequest | undefined {
  return readNextRequest(stateDir, false);
}

/** Take the oldest request. The file is removed so a crash cannot run it twice. */
export function takeNextRequest(stateDir: string): UpdateRequest | undefined {
  return readNextRequest(stateDir, true);
}

export function nextTickTrigger(stateDir: string, dryRun: boolean): UpdateTrigger {
  const request = dryRun ? peekNextRequest(stateDir) : takeNextRequest(stateDir);
  return request ? requestToTrigger(request) : { kind: "auto" };
}

function readNextRequest(stateDir: string, consume: boolean): UpdateRequest | undefined {
  const dir = requestsDir(stateDir);
  if (!fs.existsSync(dir)) return undefined;
  const names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as UpdateRequest;
      if (raw.action !== "update-now" && raw.action !== "rollback") {
        if (consume) fs.unlinkSync(file);
        continue;
      }
      if (consume) fs.unlinkSync(file);
      return raw;
    } catch {
      if (consume) {
        try {
          fs.unlinkSync(file);
        } catch {
          // Ignore a half-written file.
        }
      }
    }
  }
  return undefined;
}

export function requestToTrigger(request: UpdateRequest): UpdateTrigger {
  if (request.action === "rollback") return { kind: "rollback", ref: request.ref };
  return { kind: "update-now" };
}

export function newRequestId(): string {
  return Math.random().toString(16).slice(2, 10);
}
