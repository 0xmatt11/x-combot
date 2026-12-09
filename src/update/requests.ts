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

/** Take the oldest request. The file is removed so a crash cannot run it twice. */
export function takeNextRequest(stateDir: string): UpdateRequest | undefined {
  const dir = requestsDir(stateDir);
  if (!fs.existsSync(dir)) return undefined;
  const names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  const name = names[0];
  if (!name) return undefined;
  const file = path.join(dir, name);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as UpdateRequest;
    fs.unlinkSync(file);
    if (raw.action !== "update-now" && raw.action !== "rollback") return undefined;
    return raw;
  } catch {
    try {
      fs.unlinkSync(file);
    } catch {
      // Ignore a half-written file.
    }
    return undefined;
  }
}

export function requestToTrigger(request: UpdateRequest): UpdateTrigger {
  if (request.action === "rollback") return { kind: "rollback", ref: request.ref };
  return { kind: "update-now" };
}

export function newRequestId(): string {
  return Math.random().toString(16).slice(2, 10);
}
