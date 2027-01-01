# Changelog

Pull requests add bullets under `## Unreleased`.

`### Public` is safe to post in a group: name the command or feature in plain language.
`### Internal` is for security, reliability, and other operator notes. Group announcements collapse those to a generic line. They are not quoted.

`npm run release -- minor` or `npm run release -- patch` moves Unreleased onto the next version and tags `vX.Y.Z`. Minor is for new user-facing features. Patch is for fixes only. A major bump is manual: `npm run release -- major`.

If the checkout has no git tag, the running version is `package.json` `version`. This tree's baseline is `v1.0.0`.

## Unreleased

### Public

- A reply to one of the bot's messages is answered the same way as `@bot`. A `!command` reply still runs as that command. `llm.reply_wake` is on by default; `!set llm_reply_wake off` turns it off in one chat.
- The owner's private menu shows how often a missed join is checked, and the owner can change it. A time saved there is the interval the bot uses. The new time is used on the next check.
- Tapping a welcome-check time confirms that choice, marks it, and points back. Tapping the same time again confirms it again.

### Internal

- `ARCHIVE_ONLY=true` stores a shared post, link, or card URL in the message text when the caption is empty or does not already include it. A post is `https://x.com/i/status/<id>`. `ARCHIVE_ONLY=true npm run history:refill-links` fills existing blank rows in place. A 429 waits and the next run resumes from the saved page. `REFILL_LINKS_DELAY_MS` pauses between pages.
- Each Chat poll still stores the newest page before history backfill. A decrypt failure on an older page no longer pins the live cursor, including on the posting bot. A failure that is still on the newest page still holds that cursor.
- Archive-only mode treats a permanent decrypt failure as final and moves the live cursor past it. The row is stored as `[undecryptable]`. A decrypted event that is not a stored message, such as a removed reaction, a read receipt, or typing, does not pin the cursor either. The cursor moves to the newest event on that page unless a key-fetch or network failure is still inside `ARCHIVE_DECRYPT_RETRY_POLLS` or `ARCHIVE_DECRYPT_RETRY_MINUTES`. A hold logs the event id and the reason at debug. The live poll does not page backward once the cursor is on the newest page.
- `ARCHIVE_ONLY=true` is a separate read-only build and is not for the posting bot. It blocks every X write except the OAuth token refresh, skips commands, games, welcomes, LLM replies, moderation, announcements, digests, and Telegram, and keeps the full Chat transcript plus every attachment (photo, GIF, video, audio, file, SVG) under `CHAT_MEDIA_DIR`. Rows store path, type, size, the X media hash, and a SHA-256 of the file. A missing hash or an expired X media object is recorded and not retried. `!help` does not list this switch.
- That interval is stored in the bot database. A restart and an automatic update keep it. A value saved from the menu is the interval that runs, including when `CHAT_POLL_INTERVAL_MS` is set. With no saved value, that variable still wins over `activity.poll_interval_ms`. The menu accepts 30 seconds through 15 minutes. The screen and the confirmation say which interval will run.
- Tapping a welcome-check time confirms that choice again when the screen text is unchanged.
- Updater test runs keep Vitest's API token outside the checkout. The updater unit sets HOME to the install directory, and Vitest writes `$HOME/.local/share/vitest/.vitest-secret-token` when `XDG_DATA_HOME` is unset. `.local/` is gitignored, so a leftover directory is not a local edit once this commit is checked out. The updater already running decides dirtiness from the gitignore in the tree now, so a checkout that already contains `.local` has to have that directory moved once before this commit can apply.

## v1.1.3 - 2026-12-10

### Public

- The owner's private menu still opens from an old button. A button that cannot run is replaced with a fresh menu.
- The log view shows the newest lines, and the console switch shows up on the attached monitor.

### Internal

- A tap is acknowledged immediately, and a slow screen does not block the next tap. The approvals lookups run together and stop after a few seconds.
- Run backup uses a non-interactive helper when that helper is installed. A run that is not allowed to start does not send a critical alert. The one-time host setup is in the operations doc.
- Restart uses the same helper path as the updater.
- An unchanged message is not sent again. API errors are logged without the request URL.
- A callback from someone who is not allowed is acknowledged.
- A backup stopped by a signal still sends a failure alert. Only the root backup script is sent through the helper. A restart command the restarter cannot start falls back to the supervisor.

## v1.1.2 - 2026-12-09

### Internal

- Update checks finish on a small host. A failed check keeps its output in the updater state directory, and alerts stay short. An npm cache in the checkout no longer blocks an update.

## v1.1.1 - 2026-12-09

### Internal

- The update installer does not add a backup timer unless asked, and it leaves an existing backup timer alone.
- The live supervisor only treats a real node or tsx process running this checkout as another copy.
- The private menu no longer includes a button for a separate bot.
- A quiet chat no longer raises the operator alert. That alert is one message when the live connection is down, then one when it recovers. `OPS_ALERT_NO_EVENT_MINUTES=0` turns it off.

## v1.1.0 - 2026-12-09

### Public

- The owner can operate the bot from a private menu. It stays off until a token and allowed user ids are set.
- The bot can report its version, update from the public branch, and roll back to a saved build.
- After a healthy update, groups where the owner is an admin get a short release note.

### Internal

- Reliability: control-panel alerts are deduped, and quiet hours hold non-critical alerts.
- Reliability: a failed update returns to the last good version and is not tried again until a newer commit is published.

## v1.0.0 - 2026-12-09

### Public

- Group moderation, games, and image commands.

### Internal

- Initial public release.
