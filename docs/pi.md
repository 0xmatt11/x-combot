# Raspberry Pi

Placeholder paths only. Point the unit at the checkout on that machine.

`x-combot.service` runs `scripts/run-live.sh`. That script is the bot's respawner: it restarts after a crash, waits on exit 75 for a new login, and **exits on SIGTERM** instead of starting a second bot. systemd should use `Restart=on-failure` so it restarts the supervisor only when the supervisor itself dies. Do not add another loop that starts the bot beside this one.

`scripts/x-combot.service` is an example. Copy it, replace `/path/to/x-combot`, then:

```bash
sudo systemctl daemon-reload
sudo systemctl restart x-combot.service
```

A stop should finish inside `TimeoutStopSec` (25s in the example). The supervisor gives the bot `X_COMBOT_TERM_GRACE_SEC` (default 15s) to finish an in-flight token write, close the Activity stream, and close the database. After a restart there should be one `tsx src/index.ts`.

Log lines use the system timezone unless `LOG_TZ` is set. The stamp includes a numeric offset. Example: `LOG_TZ=America/New_York` when the OS zone is UTC and the console should show Eastern time.

`X_COMBOT_SKIP_BACKLOG=1` re-seeds each stored Chat watermark at the newest message once per process, so a stale database is not replayed. Leave it unset to keep the stored watermark.

`CHAT_MEDIA_BACKFILL_DECRYPT_ATTEMPTS` (default 5) is how many undecrypted catch-up pages one chat gets before those files are left alone.

Exit 75 is an expired X login. The supervisor waits instead of restarting. Exit 76 is a self-heal request. Exit 77 is an operator restart from the Telegram control panel. Exit 90 is an unhandled rejection. Exit 91 is an uncaught exception. The supervisor restarts 76, 77, 90, 91, and any other non-zero code. The control panel is documented in [Telegram control panel](telegram-control.md).

`scripts/ensure-deps.sh` reinstalls only when `tsx` is missing or an installed package version differs from `package-lock.json`. If the npm registry is unreachable and `tsx` already runs, the bot still starts.

## Discord bridge

The optional X Chat ↔ Discord bridge is documented in [discord-bridge.md](discord-bridge.md). On this Pi the checkout is `/opt/x-combot` and bot state is `/mnt/xcombot-nvme/data`. Put `DISCORD_BOT_TOKEN` in `/opt/x-combot/.env`. Put the links file at `/mnt/xcombot-nvme/data/discord-bridge.json` when `DATABASE_PATH` is `/mnt/xcombot-nvme/data/bot.sqlite`. The bridge stays off until both the token and that file exist. Restart the service after editing either one.
