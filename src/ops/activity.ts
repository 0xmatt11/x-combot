export interface GroupActivity {
  id: string;
  count: number;
  lastAtMs: number;
}

export interface CommandCount {
  name: string;
  count: number;
}

/** In-process counters the status file is built from. Not persisted. */
export class OpsActivity {
  private eventsAt: number;
  private readonly messages = new Map<string, GroupActivity>();
  private readonly commands = new Map<string, number>();
  private errors: number[] = [];
  private tail: string[] = [];

  constructor(nowMs = Date.now()) {
    this.eventsAt = nowMs;
  }

  noteEvent(atMs: number): void {
    if (atMs > this.eventsAt) this.eventsAt = atMs;
  }

  lastEventAt(): number {
    return this.eventsAt;
  }

  noteMessage(conversationId: string, atMs: number): void {
    this.noteEvent(atMs);
    const current = this.messages.get(conversationId);
    if (!current) {
      this.messages.set(conversationId, { id: conversationId, count: 1, lastAtMs: atMs });
      return;
    }
    current.count += 1;
    if (atMs > current.lastAtMs) current.lastAtMs = atMs;
  }

  noteCommand(name: string): void {
    this.commands.set(name, (this.commands.get(name) ?? 0) + 1);
  }

  noteError(atMs: number): void {
    this.errors.push(atMs);
    this.errors = this.errors.filter((stamp) => atMs - stamp < 3_600_000);
  }

  errorCount(nowMs: number): number {
    this.errors = this.errors.filter((stamp) => nowMs - stamp < 3_600_000);
    return this.errors.length;
  }

  setLogTail(lines: readonly string[]): void {
    this.tail = lines.slice(-8);
  }

  logTail(): string[] {
    return [...this.tail];
  }

  groups(): GroupActivity[] {
    return [...this.messages.values()].sort((a, b) => b.lastAtMs - a.lastAtMs).slice(0, 8);
  }

  topCommands(limit = 5): CommandCount[] {
    return [...this.commands.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, limit);
  }
}
