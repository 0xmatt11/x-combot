export interface ButtonSpec {
  text: string;
  op: string;
  args?: Record<string, string>;
  confirm?: boolean;
  url?: string;
}

export interface PanelButton {
  text: string;
  data?: string;
  url?: string;
}

export interface PanelResult {
  text?: string;
  keyboard?: PanelButton[][];
  editMessageId?: number;
  answer?: string;
  /** Keep the end of a long message. Log screens use this so the newest lines stay. */
  keepTail?: boolean;
  afterSend?: () => void | Promise<void>;
}

export interface Incoming {
  kind: "message" | "callback";
  userId: string;
  chatId: string;
  text?: string;
  data?: string;
  messageId?: number;
}

export interface ControlHooks {
  now(): number;
  audit(action: string, detail?: string): void;
  consumeAfter(): (() => void | Promise<void>) | undefined;
  status(): string;
  approvals(): Promise<{ text: string; canApprove: boolean }>;
  requests(): { id: string; label: string }[];
  requestText(id: string): { text: string; status: string } | undefined;
  setRequest(id: string, status: "build" | "later" | "rejected"): string;
  ship(id: string): Promise<string>;
  release(): string;
  setAnnounce(on: boolean): string;
  approveRelease(): string;
  skipRelease(): string;
  setReleaseText(text: string): string;
  groups(): { id: string; label: string; count: number }[];
  groupText(id: string): string | undefined;
  members(id: string): { id: string; label: string }[];
  newcomers(id: string): string;
  leaderboard(id: string): string;
  seasonText(id: string): string;
  toggleDigest(id: string): string;
  mute(group: string, user: string): string;
  kick(group: string, user: string): string;
  ban(group: string, user: string): string;
  resetSeason(mode: "soft" | "hard"): string;
  broadcast(target: string, text: string): Promise<string>;
  security(): Promise<string>;
  backups(): string;
  runBackup(): Promise<string>;
  logs(): string;
  searchLogs(keyword: string): string;
  imagine(): string;
  toggleImagine(which: "image" | "video"): string;
  quiet(): string;
  setQuiet(start: number, end: number): string;
  welcome(): string;
  setWelcome(input: string): string;
  clearQuiet(): string;
  muteAlerts(which: string): string;
  clearAlertMute(): string;
  updates(): string;
  pauseUpdates(): string;
  resumeUpdates(): string;
  rollbackChoices(): { label: string; ref: string }[];
  queueUpdate(): string;
  queueRollback(ref: string | undefined): string;
  restart(): string;
  tty(): { text: string; canToggle: boolean };
  setTty(mode: string): string;
}
