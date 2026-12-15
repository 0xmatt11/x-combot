# Changelog

Pull requests add bullets under `## Unreleased`.

`### Public` is safe to post in a group: name the command or feature in plain language.
`### Internal` is for security, reliability, and other operator notes. Group announcements collapse those to a generic line. They are not quoted.

`npm run release -- minor` or `npm run release -- patch` moves Unreleased onto the next version and tags `vX.Y.Z`. Minor is for new user-facing features. Patch is for fixes only. A major bump is manual: `npm run release -- major`.

If the checkout has no git tag, the running version is `package.json` `version`. This tree's baseline is `v1.0.0`.

## Unreleased

### Public

- A join the live stream misses is welcomed within about a minute. The backup check was five minutes.

### Internal

- The Activity catch-up is `activity.poll_interval_ms` (60000). `CHAT_POLL_INTERVAL_MS` still overrides it. Eight or fewer groups, and an allowlist, are read every pass. Larger sets still rotate 8 reads per tick. One group read every minute is 15 events reads per 15 minutes, under the launch-day cap of 30, and about 1440 per day, over the launch-day cap of 1000. Two or more groups on every tick meet or pass the 15-minute cap. A 429 or 402 still waits out the existing backoff. `CHAT_POLL_INTERVAL_MS=300000` restores the five-minute cadence.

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
