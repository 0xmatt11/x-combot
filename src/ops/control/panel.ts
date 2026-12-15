import {
  WELCOME_BACK_PROMPT,
  WELCOME_CANCEL_PROMPT,
  welcomeCatchupPrompt,
  welcomeChoicePopup,
  welcomeCustomPopup,
  welcomeMenuSelection,
} from "../../chat/welcome-catchup.js";
import { log } from "../../log.js";
import { callbackAnswer, decodeButton, encodeButton, staleMenuBanner, type CallbackStore } from "./callbacks.js";
import { composeKeptTail, fitNewestLines, outboundText } from "./policy.js";
import type { ButtonSpec, ControlHooks, Incoming, PanelButton, PanelResult } from "./types.js";

const DESTRUCTIVE = new Set([
  "restart",
  "update",
  "rollback",
  "kick",
  "ban",
  "broadcast",
  "season-soft",
  "season-hard",
]);

const WAIT_MS = 5 * 60_000;

const HELP = [
  "Control panel",
  "Private menu for the owner. Buttons do not contain commands; each tap is checked here.",
  "Status, approvals, feature requests, release notes, groups, broadcast, host status, backups, logs, image and video switches, quiet hours, updates, and restart.",
  "A menu button still works after a restart. If it cannot, this panel replaces it with a fresh home menu.",
  "Restart, rollback, update, kick, ban, broadcast, and season reset ask you to confirm. The confirm button expires in a minute and works once.",
  "Update, rollback, and announcements use the updater's request files when that updater is installed. Otherwise the panel says the updater is not installed.",
  "Restart uses the updater's service helper when that helper is installed. Otherwise it exits so the supervisor starts the bot again. It does not reboot the host.",
  "Logs show the newest lines. Dashboard and Log switch the attached monitor within a few seconds.",
  "Quiet hours keep only critical alerts. Mute silences every alert until it ends.",
  "Welcome check is how often a missed join is read after the live stream misses it. A time saved here is the interval that runs. A new time is used on the next check. With no saved time, CHAT_POLL_INTERVAL_MS is used, then the YAML default.",
].join("\n\n");

interface Wait {
  kind: string;
  args: Record<string, string>;
  expiresAt: number;
}

interface View {
  text: string;
  rows: ButtonSpec[][];
  keepTail?: boolean;
}

type PanelAck = (text?: string) => void | Promise<void>;

export function createControlPanel(hooks: ControlHooks, callbacks: CallbackStore) {
  const waiting = new Map<string, Wait>();

  async function handle(input: Incoming, ack?: PanelAck): Promise<PanelResult> {
    if (input.kind === "callback") return onCallback(input, ack);
    return onMessage(input);
  }

  async function onMessage(input: Incoming): Promise<PanelResult> {
    const command = commandName(input.text ?? "");
    if (command === "start" || command === "menu") {
      waiting.delete(input.userId);
      return show(input, await render("home", {}));
    }
    if (command === "help") {
      waiting.delete(input.userId);
      return show(input, { text: HELP, rows: [back()] });
    }
    const pending = waiting.get(input.userId);
    if (pending && hooks.now() >= pending.expiresAt) waiting.delete(input.userId);
    const live = waiting.get(input.userId);
    if (live && command === undefined) return acceptText(input, live);
    if (live && command !== undefined) waiting.delete(input.userId);
    return show(input, await render("home", {}));
  }

  async function acceptText(input: Incoming, pending: Wait): Promise<PanelResult> {
    waiting.delete(input.userId);
    const text = (input.text ?? "").trim();
    if (pending.kind === "broadcast") {
      const body = outboundText(text).slice(0, 500);
      if (!body) return show(input, await render("broadcast", {}));
      return confirm(input, "broadcast", {
        ...pending.args,
        text: body,
        back: "broadcast",
      });
    }
    if (pending.kind === "announce") {
      const saved = hooks.setReleaseText(outboundText(text).slice(0, 1000));
      hooks.audit("announce-edit");
      return show(input, await render("release", {}), saved);
    }
    if (pending.kind === "logs") {
      const tty = hooks.tty();
      return show(input, {
        text: fitNewestLines(hooks.searchLogs(text), tty.text),
        rows: logRows(tty),
        keepTail: true,
      });
    }
    if (pending.kind === "quiet") {
      const parsed = parseHours(text);
      const banner = parsed ? hooks.setQuiet(parsed.start, parsed.end) : "Send two hours, for example 22 7.";
      if (parsed) hooks.audit("quiet");
      return show(input, await render("quiet", {}), banner);
    }
    if (pending.kind === "welcome") {
      const banner = hooks.setWelcome(text);
      if (!banner.startsWith("Send ")) hooks.audit("welcome");
      return presentWelcome(input, await render("welcome", {}), banner);
    }
    return show(input, await render("home", {}));
  }

  async function onCallback(input: Incoming, ack?: PanelAck): Promise<PanelResult> {
    const read = resolveCallback(input.data ?? "", input.userId);
    if (!read.ok) {
      log.info(`Telegram control panel ignored a button (${read.reason}).`);
      await notify(ack, callbackAnswer(read.reason));
      const home = await render("home", {});
      return { ...show(input, home, staleMenuBanner(read.reason)), answer: callbackAnswer(read.reason) };
    }
    // A tap, including Cancel, leaves the text prompt before the acknowledgement returns.
    // The next message can arrive while that request is still in flight.
    waiting.delete(input.userId);
    if (read.op === "wait") {
      const started = beginWait(input, read.args);
      if ((read.args.kind ?? "") === "welcome") {
        const answer = welcomeCustomPopup();
        await notify(ack, answer);
        return { ...started, answer };
      }
      await notify(ack);
      return started;
    }
    if (read.op === "prompt") {
      const asked = confirm(input, read.args.name ?? "", read.args);
      await notify(ack);
      return asked;
    }
    // Welcome answers with the saved choice. An empty answer first would hide that toast,
    // and a repeat tap does not change the message, so the toast is the confirmation.
    const welcomeDo = read.op === "do" && (read.args.name ?? "") === "welcome";
    // Stop the spinner before any slow screen or command. The toast is empty on success.
    if (!welcomeDo) await notify(ack);
    if (read.op === "nav") return show(input, await render(read.args.screen ?? "home", read.args));
    if (read.op === "exec") return finishExec(input, read.args);
    if (read.op === "do") {
      const done = await finishDo(input, read.args);
      if (welcomeDo) await notify(ack, done.answer);
      return done;
    }
    log.info("Telegram control panel ignored a button (unknown).");
    return freshHome(input);
  }

  function freshHome(input: Incoming): PanelResult {
    return { ...show(input, home(), staleMenuBanner("unknown")), answer: callbackAnswer("unknown") };
  }

  function confirm(input: Incoming, name: string, args: Record<string, string>): PanelResult {
    if (!DESTRUCTIVE.has(name)) return freshHome(input);
    return show(input, {
      text: confirmText(name, args),
      rows: [
        [
          { text: "Confirm", op: "exec", args: { ...args, name }, confirm: true },
          { text: "Cancel", op: "nav", args: { screen: args.back || "home", id: args.group ?? "" } },
        ],
      ],
    });
  }

  function beginWait(input: Incoming, args: Record<string, string>): PanelResult {
    const kind = args.kind ?? "";
    if (!kind) return freshHome(input);
    waiting.set(input.userId, { kind, args, expiresAt: hooks.now() + WAIT_MS });
    return show(input, {
      text: waitText(kind),
      rows: [[{ text: "Cancel", op: "nav", args: { screen: args.back || "home", id: args.group ?? "" } }]],
    });
  }

  async function finishExec(input: Incoming, args: Record<string, string>): Promise<PanelResult> {
    const name = args.name ?? "";
    if (!DESTRUCTIVE.has(name)) return freshHome(input);
    hooks.audit(name);
    const banner = await run(() => exec(hooks, name, args));
    const afterSend = hooks.consumeAfter();
    const screen = args.back || "home";
    const view = await render(screen, { id: args.group ?? "" });
    return { ...show(input, view, banner), ...(afterSend ? { afterSend } : {}) };
  }

  async function finishDo(input: Incoming, args: Record<string, string>): Promise<PanelResult> {
    const name = args.name ?? "";
    hooks.audit(name);
    const banner = await run(() => immediate(hooks, name, args));
    const screen = args.screen || "home";
    const view = await render(screen, args);
    if (name === "welcome") return presentWelcome(input, view, banner);
    return show(input, view, banner);
  }

  async function render(screen: string, args: Record<string, string>): Promise<View> {
    try {
      return await renderScreen(hooks, screen, args);
    } catch {
      return { text: "That screen failed to load.", rows: [back()] };
    }
  }

  function show(input: Incoming, view: View, banner?: string): PanelResult {
    const text = view.keepTail
      ? composeKeptTail(banner, view.text)
      : outboundText(banner ? `${banner}\n\n${view.text}` : view.text);
    return {
      text,
      keyboard: bind(input.userId, view.rows),
      ...(view.keepTail ? { keepTail: true } : {}),
      ...(input.kind === "callback" && input.messageId !== undefined ? { editMessageId: input.messageId } : {}),
    };
  }

  function presentWelcome(input: Incoming, view: View, banner: string): PanelResult {
    const accepted = !banner.startsWith("Send ");
    const text = accepted ? `${view.text}\n\n${banner}\n\n${WELCOME_BACK_PROMPT}` : `${banner}\n\n${view.text}`;
    const answer = accepted ? welcomeChoicePopup(banner) : banner;
    return { ...show(input, { ...view, text }), answer };
  }

  function bind(userId: string, rows: ButtonSpec[][]): PanelButton[][] {
    return rows.map((row) =>
      row.map((button) => {
        const text = outboundText(button.text).slice(0, 60) || "Open";
        if (button.url) return { text, url: button.url };
        const args = button.args ?? {};
        const encoded = button.confirm === true ? undefined : encodeButton(button.op, args, userId);
        if (encoded) return { text, data: encoded };
        const data = callbacks.put(userId, { op: button.op, args }, button.confirm === true);
        return { text, data };
      }),
    );
  }

  function resolveCallback(data: string, userId: string) {
    const decoded = decodeButton(data);
    if (decoded) {
      if (decoded.userId !== userId) return { ok: false as const, reason: "user" as const };
      return { ok: true as const, op: decoded.op, args: decoded.args };
    }
    return callbacks.read(data, userId);
  }

  return { handle };
}

async function renderScreen(hooks: ControlHooks, screen: string, args: Record<string, string>): Promise<View> {
  switch (screen) {
    case "status":
      return { text: hooks.status(), rows: [back()] };
    case "approvals":
      return approvals(hooks);
    case "requests":
      return requests(hooks);
    case "request":
      return request(hooks, args.id ?? "");
    case "release":
      return release(hooks);
    case "groups":
      return groups(hooks);
    case "group":
      return group(hooks, args.id ?? "");
    case "members":
      return members(hooks, args.id ?? args.group ?? "", args.mode ?? "mute");
    case "joins":
      return { text: hooks.newcomers(args.id ?? ""), rows: [backTo("group", args.id ?? "")] };
    case "leaders":
      return { text: hooks.leaderboard(args.id ?? ""), rows: [backTo("group", args.id ?? "")] };
    case "season":
      return season(hooks, args.id ?? "");
    case "broadcast":
      return broadcast(hooks);
    case "security":
      return { text: await hooks.security(), rows: [back()] };
    case "backups":
      return backups(hooks);
    case "logs":
      return logs(hooks);
    case "imagine":
      return imagine(hooks);
    case "quiet":
      return quiet(hooks);
    case "welcome":
      return welcome(hooks);
    case "updates":
      return updates(hooks);
    case "rollback":
      return rollback(hooks);
    case "help":
      return { text: HELP, rows: [back()] };
    default:
      return home();
  }
}

function home(): View {
  return {
    text: "x-combot control\nChoose a section. Destructive actions ask you to confirm.",
    rows: [
      [
        { text: "Status", op: "nav", args: { screen: "status" } },
        { text: "Approvals", op: "nav", args: { screen: "approvals" } },
      ],
      [
        { text: "Requests", op: "nav", args: { screen: "requests" } },
        { text: "Release notes", op: "nav", args: { screen: "release" } },
      ],
      [
        { text: "Groups", op: "nav", args: { screen: "groups" } },
        { text: "Broadcast", op: "nav", args: { screen: "broadcast" } },
      ],
      [
        { text: "Pi / security", op: "nav", args: { screen: "security" } },
        { text: "Backups", op: "nav", args: { screen: "backups" } },
      ],
      [
        { text: "Logs", op: "nav", args: { screen: "logs" } },
        { text: "Imagine", op: "nav", args: { screen: "imagine" } },
      ],
      [
        { text: "Quiet hours", op: "nav", args: { screen: "quiet" } },
        { text: "Updates", op: "nav", args: { screen: "updates" } },
      ],
      [
        { text: "Welcome check", op: "nav", args: { screen: "welcome" } },
        { text: "Set check", op: "wait", args: { kind: "welcome", back: "welcome" } },
      ],
      [{ text: "Help", op: "nav", args: { screen: "help" } }],
    ],
  };
}

async function approvals(hooks: ControlHooks): Promise<View> {
  const view = await hooks.approvals();
  const rows: ButtonSpec[][] = [];
  if (view.canApprove) {
    rows.push([
      { text: "Approve", op: "prompt", args: { name: "update", back: "approvals" } },
      { text: "Hold", op: "do", args: { name: "hold", screen: "approvals" } },
    ]);
  }
  rows.push(back());
  return { text: view.text, rows };
}

function requests(hooks: ControlHooks): View {
  const items = hooks.requests();
  if (items.length === 0) return { text: "No open requests.", rows: [back()] };
  return {
    text: "Requests",
    rows: [
      ...items.map((item) => [
        { text: item.label, op: "nav", args: { screen: "request", id: item.id } },
      ]),
      back(),
    ],
  };
}

function request(hooks: ControlHooks, id: string): View {
  const item = hooks.requestText(id);
  if (!item) return { text: "That request is gone.", rows: [backTo("requests")] };
  const rows: ButtonSpec[][] = [
    [
      { text: "Build", op: "do", args: { name: "build", id, screen: "request" } },
      { text: "Later", op: "do", args: { name: "later", id, screen: "request" } },
      { text: "Reject", op: "do", args: { name: "reject", id, screen: "request" } },
    ],
  ];
  if (item.status === "build") {
    rows.push([{ text: "Shipped", op: "do", args: { name: "ship", id, screen: "request" } }]);
  }
  rows.push(backTo("requests"));
  return { text: item.text, rows };
}

function release(hooks: ControlHooks): View {
  return {
    text: hooks.release(),
    rows: [
      [
        { text: "Approve", op: "do", args: { name: "approve-notes", screen: "release" } },
        { text: "Skip", op: "do", args: { name: "skip-notes", screen: "release" } },
        { text: "Edit", op: "wait", args: { kind: "announce", back: "release" } },
      ],
      [
        { text: "Announcements on", op: "do", args: { name: "announce-on", screen: "release" } },
        { text: "Announcements off", op: "do", args: { name: "announce-off", screen: "release" } },
      ],
      back(),
    ],
  };
}

function groups(hooks: ControlHooks): View {
  const items = hooks.groups();
  if (items.length === 0) return { text: "No groups yet.", rows: [back()] };
  return {
    text: "Groups",
    rows: [
      ...items.map((item) => [
        {
          text: `${item.label} · ${item.count}`,
          op: "nav",
          args: { screen: "group", id: item.id },
        },
      ]),
      back(),
    ],
  };
}

function group(hooks: ControlHooks, id: string): View {
  const text = hooks.groupText(id);
  if (!text) return { text: "That group is not available.", rows: [backTo("groups")] };
  return {
    text,
    rows: [
      [
        { text: "Mute", op: "nav", args: { screen: "members", id, mode: "mute" } },
        { text: "Kick", op: "nav", args: { screen: "members", id, mode: "kick" } },
        { text: "Ban", op: "nav", args: { screen: "members", id, mode: "ban" } },
      ],
      [
        { text: "Leaderboard", op: "nav", args: { screen: "leaders", id } },
        { text: "Season", op: "nav", args: { screen: "season", id } },
      ],
      [
        { text: "Digest", op: "do", args: { name: "digest", id, screen: "group" } },
        { text: "Who's new", op: "nav", args: { screen: "joins", id } },
      ],
      backTo("groups"),
    ],
  };
}

function members(hooks: ControlHooks, id: string, mode: string): View {
  const people = hooks.members(id);
  if (people.length === 0) return { text: "No recent members.", rows: [backTo("group", id)] };
  const rows = people.map((person) => {
    if (mode === "kick" || mode === "ban") {
      return [
        {
          text: person.label,
          op: "prompt",
          args: { name: mode, group: id, user: person.id, label: person.label, back: "group" },
        },
      ];
    }
    return [
      {
        text: person.label,
        op: "do",
        args: { name: "mute", group: id, id, user: person.id, screen: "group" },
      },
    ];
  });
  return { text: mode === "mute" ? "Mute a recent member." : `Choose a member to ${mode}.`, rows: [...rows, backTo("group", id)] };
}

function season(hooks: ControlHooks, id: string): View {
  return {
    text: hooks.seasonText(id),
    rows: [
      [
        { text: "Season reset", op: "prompt", args: { name: "season-soft", back: "season", group: id } },
        { text: "Hard reset", op: "prompt", args: { name: "season-hard", back: "season", group: id } },
      ],
      backTo("group", id),
    ],
  };
}

function broadcast(hooks: ControlHooks): View {
  const rows: ButtonSpec[][] = [
    [{ text: "All groups", op: "wait", args: { kind: "broadcast", target: "all", targetLabel: "all groups", back: "broadcast" } }],
  ];
  for (const group of hooks.groups()) {
    rows.push([
      {
        text: group.label,
        op: "wait",
        args: { kind: "broadcast", target: group.id, targetLabel: group.label, back: "broadcast" },
      },
    ]);
  }
  rows.push(back());
  return { text: "Broadcast. Pick who receives it, then send the text. Nothing is posted until you confirm.", rows };
}

function logs(hooks: ControlHooks): View {
  const tty = hooks.tty();
  return {
    text: fitNewestLines(hooks.logs(), tty.text),
    rows: logRows(tty),
    keepTail: true,
  };
}

function logRows(tty: { canToggle: boolean }): ButtonSpec[][] {
  const rows: ButtonSpec[][] = [[{ text: "Search", op: "wait", args: { kind: "logs", back: "logs" } }]];
  if (tty.canToggle) {
    rows.push([
      { text: "Dashboard", op: "do", args: { name: "tty", mode: "dashboard", screen: "logs" } },
      { text: "Log", op: "do", args: { name: "tty", mode: "log", screen: "logs" } },
    ]);
  }
  rows.push(back());
  return rows;
}

function backups(hooks: ControlHooks): View {
  return {
    text: hooks.backups(),
    rows: [[{ text: "Run backup now", op: "do", args: { name: "backup", screen: "backups" } }], back()],
  };
}

function imagine(hooks: ControlHooks): View {
  return {
    text: hooks.imagine(),
    rows: [
      [
        { text: "Toggle image", op: "do", args: { name: "imagine-image", screen: "imagine" } },
        { text: "Toggle video", op: "do", args: { name: "imagine-video", screen: "imagine" } },
      ],
      back(),
    ],
  };
}

function welcome(hooks: ControlHooks): View {
  const text = hooks.welcome();
  const selected = welcomeMenuSelection(text);
  const label = (name: string, choice: string) => (selected === choice ? `✓ ${name}` : name);
  return {
    text,
    rows: [
      [
        { text: label("30 seconds", "30 seconds"), op: "do", args: { name: "welcome", value: "30s", screen: "welcome" } },
        { text: label("1 minute", "1 minute"), op: "do", args: { name: "welcome", value: "1m", screen: "welcome" } },
      ],
      [
        { text: label("2 minutes", "2 minutes"), op: "do", args: { name: "welcome", value: "2m", screen: "welcome" } },
        { text: label("5 minutes", "5 minutes"), op: "do", args: { name: "welcome", value: "5m", screen: "welcome" } },
      ],
      [
        { text: label("10 minutes", "10 minutes"), op: "do", args: { name: "welcome", value: "10m", screen: "welcome" } },
        { text: label("15 minutes", "15 minutes"), op: "do", args: { name: "welcome", value: "15m", screen: "welcome" } },
      ],
      [
        { text: label("Custom", "custom"), op: "wait", args: { kind: "welcome", back: "welcome" } },
        { text: label("Use default", "default"), op: "do", args: { name: "welcome", value: "default", screen: "welcome" } },
      ],
      back(),
    ],
  };
}

function quiet(hooks: ControlHooks): View {
  return {
    text: hooks.quiet(),
    rows: [
      [
        { text: "22:00–07:00", op: "do", args: { name: "quiet", start: "22", end: "7", screen: "quiet" } },
        { text: "23:00–08:00", op: "do", args: { name: "quiet", start: "23", end: "8", screen: "quiet" } },
      ],
      [
        { text: "Custom", op: "wait", args: { kind: "quiet", back: "quiet" } },
        { text: "Quiet off", op: "do", args: { name: "quiet-off", screen: "quiet" } },
      ],
      [
        { text: "Mute 1h", op: "do", args: { name: "mute-alerts", which: "1h", screen: "quiet" } },
        { text: "Mute 4h", op: "do", args: { name: "mute-alerts", which: "4h", screen: "quiet" } },
      ],
      [
        { text: "Mute until tomorrow", op: "do", args: { name: "mute-alerts", which: "tomorrow", screen: "quiet" } },
        { text: "Unmute", op: "do", args: { name: "unmute-alerts", screen: "quiet" } },
      ],
      back(),
    ],
  };
}

function updates(hooks: ControlHooks): View {
  return {
    text: hooks.updates(),
    rows: [
      [
        { text: "Check", op: "nav", args: { screen: "updates" } },
        { text: "Update now", op: "prompt", args: { name: "update", back: "updates" } },
      ],
      [
        { text: "Pause", op: "do", args: { name: "pause", screen: "updates" } },
        { text: "Resume", op: "do", args: { name: "resume", screen: "updates" } },
      ],
      [
        { text: "Rollback", op: "nav", args: { screen: "rollback" } },
        { text: "Restart bot", op: "prompt", args: { name: "restart", back: "updates" } },
      ],
      back(),
    ],
  };
}

function rollback(hooks: ControlHooks): View {
  const choices = hooks.rollbackChoices();
  if (choices.length === 0) return { text: "Updater not installed", rows: [backTo("updates")] };
  return {
    text: "Choose a version to roll back to.",
    rows: [
      ...choices.map((choice) => [
        {
          text: choice.label,
          op: "prompt",
          args: { name: "rollback", ref: choice.ref, back: "rollback" },
        },
      ]),
      backTo("updates"),
    ],
  };
}

function confirmText(name: string, args: Record<string, string>): string {
  const who = args.label || "that member";
  switch (name) {
    case "restart":
      return "Restart the bot? The supervisor starts it again. The host is not rebooted.";
    case "update":
      return "Queue an update now? It runs on the next updater check.";
    case "rollback":
      return args.ref ? `Roll back to ${args.ref}?` : "Roll back to the previous version?";
    case "kick":
      return `Soft-mute ${who} for 30 days? X cannot remove members.`;
    case "ban":
      return `Soft-mute ${who} until you unmute them? X cannot remove members.`;
    case "broadcast":
      return `Send this to ${args.targetLabel || "the selected chats"}?\n\n${args.text || ""}`;
    case "season-soft":
      return "Archive this month's season board and clear it? Lifetime XP stays.";
    case "season-hard":
      return "Zero lifetime XP and grow length for every group?";
    default:
      return "Confirm this action?";
  }
}

function waitText(kind: string): string {
  if (kind === "broadcast") return "Send the message text. It is not posted until you confirm.";
  if (kind === "announce") return "Send the replacement announcement text.";
  if (kind === "logs") return "Send a word to search the log.";
  if (kind === "quiet") return "Send the start and end hours, for example 22 7.";
  if (kind === "welcome") return `${welcomeCatchupPrompt()}\n\n${WELCOME_CANCEL_PROMPT}`;
  return "Send the text.";
}

async function exec(hooks: ControlHooks, name: string, args: Record<string, string>): Promise<string> {
  switch (name) {
    case "restart":
      return hooks.restart();
    case "update":
      return hooks.queueUpdate();
    case "rollback":
      return hooks.queueRollback(args.ref || undefined);
    case "kick":
      return hooks.kick(args.group ?? "", args.user ?? "");
    case "ban":
      return hooks.ban(args.group ?? "", args.user ?? "");
    case "broadcast":
      return hooks.broadcast(args.target ?? "", args.text ?? "");
    case "season-soft":
      return hooks.resetSeason("soft");
    case "season-hard":
      return hooks.resetSeason("hard");
    default:
      return "That action is not available.";
  }
}

async function immediate(hooks: ControlHooks, name: string, args: Record<string, string>): Promise<string> {
  switch (name) {
    case "hold":
    case "pause":
      return hooks.pauseUpdates();
    case "resume":
      return hooks.resumeUpdates();
    case "digest":
      return hooks.toggleDigest(args.id ?? "");
    case "mute":
      return hooks.mute(args.group ?? "", args.user ?? "");
    case "build":
      return hooks.setRequest(args.id ?? "", "build");
    case "later":
      return hooks.setRequest(args.id ?? "", "later");
    case "reject":
      return hooks.setRequest(args.id ?? "", "rejected");
    case "ship":
      return hooks.ship(args.id ?? "");
    case "imagine-image":
      return hooks.toggleImagine("image");
    case "imagine-video":
      return hooks.toggleImagine("video");
    case "backup":
      return hooks.runBackup();
    case "announce-on":
      return hooks.setAnnounce(true);
    case "announce-off":
      return hooks.setAnnounce(false);
    case "approve-notes":
      return hooks.approveRelease();
    case "skip-notes":
      return hooks.skipRelease();
    case "tty":
      return hooks.setTty(args.mode ?? "");
    case "quiet":
      return hooks.setQuiet(Number(args.start), Number(args.end));
    case "quiet-off":
      return hooks.clearQuiet();
    case "mute-alerts":
      return hooks.muteAlerts(args.which ?? "");
    case "unmute-alerts":
      return hooks.clearAlertMute();
    case "welcome":
      return hooks.setWelcome(args.value ?? "");
    default:
      return "That action is not available.";
  }
}

async function notify(ack: PanelAck | undefined, text?: string): Promise<void> {
  if (!ack) return;
  await ack(text);
}

async function run(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn();
  } catch {
    return "That action failed.";
  }
}

function back(screen = "home"): ButtonSpec[] {
  return [{ text: "Back", op: "nav", args: { screen } }];
}

function backTo(screen: string, id = ""): ButtonSpec[] {
  return [{ text: "Back", op: "nav", args: { screen, ...(id ? { id } : {}) } }];
}

function commandName(text: string): string | undefined {
  const match = /^\/([a-z0-9_]+)(?:@\w+)?(?:\s|$)/i.exec(text.trim());
  return match?.[1]?.toLowerCase();
}

function parseHours(text: string): { start: number; end: number } | undefined {
  const match = /^(\d{1,2})\s+(\d{1,2})$/.exec(text.trim());
  if (!match?.[1] || !match[2]) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > 23 || end > 23) return undefined;
  return { start, end };
}
