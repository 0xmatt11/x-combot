import fs from "node:fs";
import path from "node:path";

/** Replace a file with mode 0600. The temp file is in the same directory. */
export function writePrivateFile(filePath: string, body: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, 0o600);
}

export function writePrivateJson(filePath: string, value: unknown): void {
  writePrivateFile(filePath, `${JSON.stringify(value)}\n`);
}

export function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}
