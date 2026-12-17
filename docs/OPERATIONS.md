# Operations

This is the production shape of the bot. It names policies, not addresses, account names, or key material. Install paths below use placeholders.

## Host

The bot runs as a systemd service under a dedicated account. The service starts a supervisor script, which starts the bot and restarts it if it crashes. A console on the attached monitor follows that log.

Bot state and the environment file live in the checkout and are never replaced by an update. They are not in git.

## Archive-only

`ARCHIVE_ONLY=true` is a second process for reading one account into its own SQLite file. Do not set it on the service that posts in groups. That process does not send, delete, upload, register a Chat key, or open the Telegram panel. It does keep the full transcript and every decrypted attachment. A message that can never be decrypted is stored as `[undecryptable]` and the live cursor moves past it. A decrypted event that is not a stored message, such as a removed reaction, does not pin the cursor. The cursor moves to the newest event on that page unless a key-fetch or network failure is still inside `ARCHIVE_DECRYPT_RETRY_POLLS` (default 8) or `ARCHIVE_DECRYPT_RETRY_MINUTES` (default 10). A hold logs the event id and the reason at debug. `CHAT_MEDIA_DIR` chooses the directory. A file X no longer serves (HTTP 404 or 410) is marked failed. An attachment with no `media_hash_key` is marked `no_hash` and is not downloaded. `npm run oauth -- --readonly` asks only for read scopes.

## Updates

A timer outside the bot process checks the public GitHub branch over HTTPS every few minutes. Anyone can read the repo. Only the owner can push.

The check fetches the branch tip and refuses the update unless that tip matches the public branch and is a fast-forward of the deployed commit. An owner can set an explicit override on the host when a history rewrite is intentional. The default is to refuse.

Before the live checkout changes, the new commit is built in a separate copy. Dependencies are installed only when the lockfile changed. That install keeps its npm cache outside the checkout. The typecheck and the test suite run there without the real environment file. Their full output is saved under the updater state directory (`logs/` next to the state file, one file per commit, the last 10 kept). The updater log names that file when a check fails. Alerts do not include the test output. If the disk is too full, or the checkout has local edits outside an optional overlay directory, the update stops and leaves the live tree alone. Untracked files that git ignores are not local edits.

The update unit sets HOME to the install directory. Vitest stores an API token under `$XDG_DATA_HOME/vitest`, or under `$HOME/.local/share/vitest` when that variable is unset. Test runs point the XDG data, state, cache, and config directories at the temp directory, so that token is not created in the live checkout. `.local/` is gitignored. A checkout that already contains `.local` before this gitignore is in the tree still looks dirty to the updater that is running now, because that check uses the gitignore already checked out. Move that directory out of the checkout once so this commit can apply. After it applies, a leftover `.local` does not count as a local edit.

On success the service is stopped, the checkout switches, and the service is started once. A health check waits until the service is up and the process has logged a successful start. When the live stream is in use, the check also waits for that stream. If the check fails, the previous version is restored and started, and that commit is remembered so it is not tried again until a newer one is published.

A manual rollback pauses automatic updates until the owner resumes them. The last few builds are kept so a rollback does not rebuild.

Commands, from the checkout:

```bash
npm run update -- status
npm run update -- versions
npm run update -- update-now
npm run update -- rollback
npm run update -- rollback 1.1.0
npm run update -- pin
npm run update -- unpin
```

`rollback` accepts a version (`1.1.0` or `v1.1.0`) or a commit that is still in the saved builds. Add `--dry-run` to print the decision without changing anything.

In chat, only the owner can use `!version`, `!update`, `!rollback`, `!updates pause|resume`, and `!announce`. Those commands queue work for the timer. They do not give the bot account a shell.

Install the timer on the host with `scripts/install-updater.sh --help` for the flags. Pass the install directory and the service account. It does not embed those values in git. A backup timer is not installed unless you pass `--with-backups`. If one is already installed, that flag leaves it alone.

## Versions

`package.json` `version` is the only version number. `!status` and `!version` show it as `vX.Y.Z` plus the short commit. Deploy history uses the same label.

Each pull request adds an Unreleased note. Releasing stamps that section and tags `vX.Y.Z`:

```bash
npm run release -- minor
npm run release -- patch
```

Minor is for new user-facing features. Patch is for fixes only. Major is manual. Push the release commit and the tag yourself. The timer does not push.

## Release notes

After a healthy update (not a rollback, and not a failed check), the next bot start posts a short note in each group where the owner is an admin. The note says `x-combot vX.Y.Z just launched`, the short commit, and the public changelog lines. Internal notes become one of: security improvements, bug fixes and stability improvements, or performance improvements. The same commit is not posted twice. Posts are spaced out.

`!announce preview` shows that public text. `!announce off` pauses the posts. The default is on.

## Backups

A nightly timer writes an encrypted archive of the bot state directory. Pull that archive off the machine. The archive is not a substitute for the environment file if you store that separately; include it in what you copy.

Restore on a replacement machine: decrypt the archive with the age identity, extract it into the state directory, restore the environment file, and start the service. Do not commit the archive or the identity.

`scripts/backup-state.sh` reads the source directory, the destination directory, and the age recipient from the environment. Until those are set, the timer exits without writing a file.

The control panel's Run backup button does not execute that root-only script as the service account. It runs a fixed helper with `sudo -n` and no arguments. One-time, as root:

1. Copy `deploy/sbin/xcombot-backup` to `/usr/local/sbin/xcombot-backup` and make it executable. It runs `/usr/local/sbin/xcombot-backup.sh` and accepts no arguments.
2. Allow only that helper for the service account, with no password. The template is `deploy/sudoers/xcombot-backup.in`. Replace the account placeholder, install the file mode `0440`, and check it with `visudo -cf`.

`scripts/install-updater.sh --with-backups` installs the helper and the sudoers file. It still leaves an existing backup timer alone. A manual run that is not allowed to start tells the owner and does not send a critical alert. A backup that starts and fails still does.

Restart from the panel uses the same `sudo -n` service helper as the updater (`/usr/local/sbin/xcombot-service-ctl`). That helper and its sudoers file come from the updater install. No second setup is required when the updater is already installed.

## Logs

Bot and updater logs are rotated, compressed, and limited to a short history. Check output for each candidate commit is kept with the updater state, latest 10 files. The system journal has a size cap so logs cannot fill the disk.

The control panel's Logs screen can switch the attached monitor between the status view and the log. It writes the mode file, and `scripts/tty1.sh` watches that file. Restart the console unit once after upgrading so it is running that script. After that, the buttons apply within a few seconds and do not need another restart.

## Firewall and SSH

The host firewall denies new incoming connections. SSH is key-only and is limited to the local network and the tailnet. Passwords are off.

## Image and video commands

Chromium is installed so image and video commands can run later. Both stay off until an operator turns them on. They are not part of an update check.

## Alerts

Optional alerts can go to a private chat when credentials are present in the environment. They stay off when those values are unset. The messages name the version and whether the update, rollback, or failure happened. They do not include secrets.
