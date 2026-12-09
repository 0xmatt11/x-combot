/**
 * Local status screen for a text console. Does not open a port.
 * The bot process writes the status file. This program only reads it and the log.
 */
import fs from "node:fs";
import { renderStatusBoard, type StatusBoard } from "../src/ops/board.js";
import { redactLine } from "../src/ops/redact.js";

const statusPath = process.env.OPS_STATUS_PATH?.trim() || "data/status-board.json";
const logPath = process.env.OPS_LOG_PATH?.trim() || process.env.X_COMBOT_LOG?.trim() || "logs/bot.log";
const once = process.argv.includes("--once");
const intervalMs = 2_000;

function readBoard(): StatusBoard | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(statusPath, "utf8")) as StatusBoard;
    if (!parsed || typeof parsed !== "object" || typeof parsed.nowMs !== "number") return undefined;
    parsed.logTail = tail(logPath).map((line) => redactLine(line));
    return parsed;
  } catch {
    return undefined;
  }
}

function tail(file: string): string[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    const length = Math.min(stat.size, 8_192);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
    return buffer
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .slice(-8);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function frame(): string {
  const board = readBoard();
  if (!board) {
    const lines = tail(logPath).map((line) => redactLine(line));
    return ["x-combot status file is not ready.", "", "Log", ...(lines.length ? lines.map((line) => `  ${line}`) : ["  (empty)"])].join("\n");
  }
  return renderStatusBoard(board);
}

function paint(): void {
  const body = `${frame()}\n`;
  if (process.stdout.isTTY) process.stdout.write(`\x1b[H\x1b[2J${body}`);
  else process.stdout.write(body);
}

paint();
if (!once) setInterval(paint, intervalMs);
