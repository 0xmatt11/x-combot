# Telegram control panel

Private menu for the owner. It does not listen on a port. It long-polls the Telegram Bot API (`getUpdates`) over outbound HTTPS. A webhook is not registered.

`ARCHIVE_ONLY=true` does not start this panel or operator alerts, even when the tokens are set. The panel is off when `TELEGRAM_CONTROL_BOT_TOKEN` is unset. Alerts then use `TELEGRAM_ALERT_BOT_TOKEN` and `TELEGRAM_ALERT_CHAT_ID` if both are set. When the control token is set, alerts go to the allowed users through that bot.

Do not commit tokens, numeric ids, or hostnames. Put them only in the environment. `.env.example` has placeholders.

## BotFather

1. Open `@BotFather` in Telegram and create a bot. Copy the token into `TELEGRAM_CONTROL_BOT_TOKEN`.
2. Message that bot in a private chat and send `/start`.
3. Set `TELEGRAM_CONTROL_ALLOWED_USER_IDS` to the numeric user id (or several, comma-separated). A username is rejected.
4. Start x-combot. `/start` and `/menu` open the menu. `/help` explains it.

Only a private chat from an allowed id is operated. Another private chat gets one refusal and is then ignored. Messages in groups are ignored.

One process holds the control lock. A second poller stops instead of running beside the first.

## Menu

Status, pending updates and open pull requests, the `!request` queue, release notes, groups, broadcast, host status, backups, logs, image and video switches, quiet hours, updates, the welcome check, and help. The rows stay in pairs, and Help is the last row. Each screen has a Back button. Button payloads are random ids stored in the process, or a short encoded action that still works after a restart. They are not the command text. This menu does not link to any other bot.

Welcome check is how often a missed join is read when the live Activity stream misses it. The screen shows the interval that is actually running and where it came from: a value saved from this menu, then `CHAT_POLL_INTERVAL_MS`, then `activity.poll_interval_ms`. Presets are 30 seconds, 1 minute, 2 minutes, 5 minutes, 10 minutes, and 15 minutes. Set check and Custom ask for a length such as `90 seconds` or `2 minutes`. Use default clears the saved value. A tap confirms the saved choice in a popup, marks that button, and tells you to tap Back. The same tap confirms again when the screen text is unchanged. When `CHAT_POLL_INTERVAL_MS` is set and a menu value is saved, the confirmation says the menu value is what runs. The allowed range is 30 seconds to 15 minutes. Shorter than that reads every group's events too often. Longer than that leaves a missed welcome waiting long enough that catch-up is effectively off. There is no off switch.

The choice is stored in the bot database (`control_settings`, key `welcome_catchup_ms`), which lives under `data/` with the rest of the bot state. A restart keeps it. An automatic update keeps it, because that update does not replace `data/`. When Activity is on, a saved menu value is used on the next check, including when `CHAT_POLL_INTERVAL_MS` is set. No extra restart is required. A rate-limit wait already in progress is left alone. With no saved menu value, `CHAT_POLL_INTERVAL_MS` is used, including a value outside the menu range. A non-numeric or non-positive value is ignored. Use default then runs that variable, or `activity.poll_interval_ms` when the variable is unset. While Activity is off, the menu value is kept and starts after Activity is enabled and the process restarts. The same allowed-user gate as the rest of this menu applies. This is not a chat command, so `!help` is unchanged.

Menu buttons keep working after a restart and after the process has handled other taps. A button that cannot run (a confirm that expired, or a menu this process does not know) is replaced with a fresh home menu. Confirm buttons still expire after 60 seconds and work once.

Kick and ban are local soft-mutes. X has no remove-member call. Restart uses the updater's service helper through `sudo -n` when `/usr/local/sbin/xcombot-service-ctl` is installed, the same command the updater uses. Otherwise it exits `77` so the supervisor starts the bot again. The host is not rebooted.

A tap is acknowledged before the screen loads. A slow screen does not block the next tap. The approvals lookups run together and stop after a few seconds.

## Updates and announcements

If `scripts/xcombot-update.ts` (or `src/update/requests.ts`) is on disk, update and rollback write a JSON file in the updater's `requests` directory. Pause, resume, and announcement on/off edit that updater's state file. The public preview is the `### Public` list under `## Unreleased` in `CHANGELOG.md`. Approve turns announcements on. The updater posts after a healthy update. Edit replaces the preview with the next message you send.

If those files are not installed, the same buttons say `Updater not installed` and do not write a request.

## Alerts

Sent automatically, and not again inside `OPS_ALERT_DEDUPE_MS`:

- The activity stream is disconnected, retrying, or has had no keepalive for `OPS_ALERT_NO_EVENT_MINUTES` (default 180). A quiet chat does not alert while that stream is connected. One alert goes out per outage, then one short "back to normal" when it recovers. `OPS_ALERT_NO_EVENT_MINUTES=0` turns this alert off. It respects quiet hours. If the process cannot see the stream and only has event times, it still waits for that threshold and only alerts when the stream also reports a disconnect or error.
- `public_keys` failures.
- X re-auth needed (exit 75).
- Update applied, rolled back, or failed (when the updater state file has a new history row).
- Backup failure.
- Low disk.
- A new line in the notice file (`OPS_NOTICE_PATH`, default `data/ops-notice` beside the database). The host writes that line. A reboot is not performed by the bot.
- Repeated errors.
- Watchdog self-heal, before exit 76.

Quiet hours (`OPS_QUIET_START_HOUR` / `OPS_QUIET_END_HOUR`, or the menu) send only critical alerts: re-auth, backup failure, low disk, `public_keys` failures, a failed update, the reboot notice, and watchdog self-heal. Mute silences every alert for 1 hour, 4 hours, or until the next morning-report hour.

The morning report runs at `OPS_MORNING_REPORT_HOUR` in `OPS_TIMEZONE` (default 8). It includes uptime, messages, errors, new members, open requests, and the version. It is skipped while alerts are muted.

## Groups, logs, and the host

Groups come from stored chat history. Mute, kick, and ban apply to a recent member. Digest, the season board, and recent joins are on the same screen.

Broadcast asks for the text, then a confirm, then posts to one group or to the groups the bot already knows.

`OPS_SECURITY_STATUS_COMMAND` is an optional program and arguments with no shell. Unset, the panel reads disk, load, memory, and temperature from the local system. Logs are the newest redacted lines, or a word search that also keeps the newest matches. The console mode line stays at the end. Tokens are removed with the same redaction as the status board.

When the dashboard unit is installed, Logs can switch the console between the status screen and the log. The reply says the monitor will switch within a few seconds. `scripts/tty1.sh` watches the mode file. Restart that unit once after upgrading so it is running the script that watches the file. The path can be moved with `X_COMBOT_TTY_MODE_FILE`. The mode file is `data/console-mode` (`dashboard` or `log`).

Backups show the newest file in `OPS_BACKUP_DIR` (name, size, time). When `OPS_BACKUP_COMMAND` is the root script `/usr/local/sbin/xcombot-backup.sh` and the helper is installed, Run backup uses `sudo -n /usr/local/sbin/xcombot-backup`. Any other configured command is left as written. A run that is not allowed to start does not send a critical alert. A backup stopped by a signal still does. The one-time host setup is in [OPERATIONS.md](OPERATIONS.md).

Image and video switches write `data/imagine-toggle.json`. The panel does not open a browser and does not call the billed image API. It only reports whether a Chrome profile or debugging URL is configured.

## Requests

`!request` rows are listed with Build, Later, and Reject. The choice is stored in SQLite. Shipped, on a row already marked Build, posts a mention in that group when the requester has an `@handle`, using the same mention helper as the notification queue.
