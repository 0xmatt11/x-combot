import fs from "node:fs";

/** One control panel per machine. A live pid keeps the lock. A dead pid does not. */
export function acquirePidLock(file: string): { release(): void } | undefined {
  fs.mkdirSync(requireDir(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return {
        release() {
          try {
            const current = fs.readFileSync(file, "utf8").trim();
            if (current === String(process.pid)) fs.unlinkSync(file);
          } catch {
            // Already released.
          }
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return undefined;
      const recorded = Number.parseInt(readPid(file), 10);
      if (Number.isInteger(recorded) && recorded > 0 && pidAlive(recorded)) return undefined;
      try {
        fs.unlinkSync(file);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function requireDir(file: string): string {
  const index = file.lastIndexOf("/");
  return index <= 0 ? "." : file.slice(0, index);
}

function readPid(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
