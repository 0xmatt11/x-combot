# x-combot

ComBot-style moderation for **classic X group DMs** and **encrypted X Chat groups** (`https://x.com/i/chat/g…`). It is a Node 20+ TypeScript process. It uses an OAuth 2.0 **user** token (not an app-only bearer) and keeps moderation state in SQLite.

The live bot account is **@miladybot669**. The handle is not hardcoded: startup calls `GET /2/users/me` and uses that account. Authorize that account. `BOT_USER_ID`, when set, must be the same numeric id as the token.

The bot does delete messages. `!purge`, soft-mute, `!del`, and the 15-minute command cleanup all call the documented delete APIs. Encrypted Chat uses `delete_for_all`, so a group admin can remove anyone's message. Classic group DMs cannot: `DELETE /2/dm_events/:id` succeeds only for events this account sent. There is still no kick API.

## What it actually does

- Welcomes joins and announces leaves (`@{username} has left`) in that same chat. A voluntary leave and a remove look the same to the API. The bot does not announce itself. A reconnect or restart does not repeat a leave it already announced.
- Public `!help` lists the commands people use most, one short line each, and ends with the repo link. `!help all` and `!commands` print the full list. Admin commands are `!admin` only.
- Admin commands: warn, kick (soft-mute only), mute, delete, purge, notes, per-group settings, admin allowlist. They are listed by `!admin`, not by `!help`. `!auth` and `!status` are owner-only (`BOT_OWNER_ID`). Admins cannot run them. `!auth` unlocks a new encrypted Chat group; until that account sends it, the group stays silent. `!status` is the health snapshot.
- `!cheese` posts a few kitten photos and a few cheese photos (separate images, not one combined picture). Search is DuckDuckGo, then Bing, then Reddit. Extra words are ignored. It does not open grok.com/imagine and it does not call api.x.ai.
- `!meow` posts one random cute kitten photo. `!meow 5` posts that many in one message (max 100; a higher count is clamped and the bot says so). A bad count gets a short usage hint. Cataas is tried first (a still tagged kitten and cute). If that fails, it uses the Wikimedia bank (`config/kitten-bank.txt`). The post is the image only. It does not open grok.com/imagine and it does not call api.x.ai.
- `!milady` posts one random Milady meme from the memedepot bank (`config/milady-bank.txt`). `!milady 5` posts that many in one message (max 100; a higher count is clamped and the bot says so). A bad count gets a short usage hint. The post is the image only. A group message that contains `milady` in any case posts that same single still. The check is a substring match and does not call a model. `MILADY_AUTO_ENABLED=false` turns the automatic post off. `MILADY_AUTO_COOLDOWN_SEC` (default 60, `0` disables the wait) limits how often one chat gets it. It does not open grok.com/imagine and it does not call api.x.ai.
- Yeag mirror: saying `yeag` as its own word, in any case, posts the plain text `yeag`. The check is a word-boundary match and does not call a model. The bot's own `yeag` does not mirror again. `YEAG_MIRROR_ENABLED=false` turns yeag mirror off. `YEAG_MIRROR_COOLDOWN_SEC` (default 10, `0` disables the wait) limits how often one chat gets it.
- `!fathom` posts one random Fathom Lines NFT image from contract `0xce62f2a3F0aB5B5f0f5c71313CDE70d96E14DE23`. The lookup is OpenSea (public GraphQL by default, or the REST NFT endpoint when `OPENSEA_API_KEY` is set). The art is SVG and is rasterized to PNG before upload. The post is the image only. Extra words are ignored. It does not open grok.com/imagine and it does not call api.x.ai.
- `!darwin`, `!lastwords`, `!obituary`, and `!finalboss` each post one canned cartoon line. Fiction only: Looney-Tunes physics, a fake last line, a roast obituary, or a video-game boss vignette. They do not describe real-world methods, do not call the LLM, and do not cost XP.
- Optional adult photos: `!boobs` and `!ass`. Off until `BOOBS_ENABLED=true`. They use the saved imagine-public bank (`BOOBS_IMAGINE_APP` and the `BOOBS_IMAGINE_PUBLIC_*` URL lists), including each command's mp4 bank. `!ass` stills rotate through `BOOBS_IMAGINE_PUBLIC_BOOTY_URLS`. If that bank is empty or exhausted, image search runs. They do not open grok.com/imagine and they do not call api.x.ai image generation. `!imagine` and `!video` still use the Chrome session. `!booty` and `!booties` are retired and do nothing.
- `!imagine <prompt>` generates one image on grok.com/imagine with the shared Chrome session. It does not use the adult-command switch and it does not call the image API while browser mode is on. An operator can turn it off from the bot machine. See [Turning Imagine off](#turning-imagine-off).
- `!video <prompt>` generates a short clip the same way. It acknowledges immediately, then posts the video (or a temporary link when the page returned one). The same operator switch can turn video off without turning image off.
- `!voice <persona> <text>` speaks that line as Girl 1 through Girl 10 and posts an audio attachment in encrypted Chat. Bare `!voice` lists those ten. Classic group DMs get a short note that Chat is required.
- Encrypted groups: decrypt with [chat-xdk](https://github.com/xdevplatform/chat-xdk), reply with an encrypted payload, and (when opted in) take `chat.received` from the X Activity API.
- With a Chat identity and no allowlist, it **tracks** every encrypted group the account is in, including groups it is added to later. A group first seen after this rule stays quiet until `BOT_OWNER_ID` sends `!auth` in that chat. Groups that already had a Chat watermark are grandfathered and keep being moderated.
- `!ask`, `@bot`, and a reply to one of the bot's messages can read recent public posts for someone in the chat or an outside `@handle`, and can search the web. A complex ask runs up to five in-process LLM workers. It does not call other Grok bots. See [Public timelines, web search, and workers](#public-timelines-web-search-and-workers).

## What X will not do

| You might expect | What this process does |
| --- | --- |
| Kick or ban | `!kick` warns, locally soft-mutes, and DMs admins. A human removes the user in the X app. There is no documented remove-member call. Add-member rotates the key; `!kick` does not call it. |
| Delete someone else's classic DM | `DELETE /2/dm_events/:id` succeeds only for events this account sent. That is a hard limit. `!purge` reports how many deletes succeeded and how many failed. |
| Delete in an encrypted group | `POST /2/chat/conversations/:id/messages/delete` with `delete_for_all` (never `delete_for_self`). chat-xdk `prepareMessageDelete` signs that action. A group admin can delete any member's message. The id is the envelope sequence id, or the numeric event id when the list omits `sequence_id`. `!purge` skips ids already stamped deleted and keeps paging until N live messages are deleted or history runs out. |
| Soft-mute in the X client | Local only, and forward-only. New text, media, replies, reactions, and edits from a muted member are deleted as they arrive, on the Activity stream and on the catch-up poll. A decrypt failure still deletes, using the envelope sequence id, and writes a placeholder history row plus a `delete-on-mute` audit. Messages already in the chat stay. They can still type in X. |
| Communities, Spaces | Unused. Group DMs, encrypted Chat, and classic 1:1 admin DMs are the surfaces. `!troll` also reads a user's public posts (`GET /2/users/:id/tweets`). |
| App-only bearer for DMs or Chat send | Reads and writes need the user token (`dm.read` / `dm.write`). |

**Credits.** DM and Chat reads are pay-per-use. On HTTP 429 the pollers wait for `x-rate-limit-reset` or `Retry-After` (about 15 seconds if neither header is present). On HTTP 402 they wait at least five minutes, or longer when `Retry-After` is larger. Restarting in a tight loop to get past 429/402 skips that backoff and keeps spending credits.

Admin notify DMs (`!kick`, filter alerts) are classic 1:1 (`POST /2/dm_conversations/with/:id/messages`). That message may not appear inside the encrypted Chat inbox.

## Clone this repo

The repo is public. Node **20 or newer**. Pushing still needs a GitHub account that can write to it.

```bash
git clone https://github.com/0xmatt11/x-combot.git
cd x-combot
npm install
cp .env.example .env
```

Fill `.env` from the tables below. Do not commit `.env`, `data/`, or `chat-keys.json`.

```bash
npm start          # tsx src/index.ts
npm run dev        # watch mode
npm test
```

## 1. X developer app

1. Create or open a Project and App at [developer.x.com](https://developer.x.com).
2. User authentication: OAuth 2.0, app type **Web App, Automated App or Bot** (confidential client).
3. Callback URI must match `REDIRECT_URI` (default `http://127.0.0.1:3000/callback`).
4. Scopes `npm run oauth` requests:
   - `dm.read`, `dm.write` — DM and Chat read/write, and `chat.*` Activity subscriptions
   - `tweet.read`, `users.read` — required alongside the DM scopes. `!troll`, `!roast`, `!linkroast`, and `!ask` use those same scopes for `GET /2/users/:id/tweets` (see [Public timelines, web search, and workers](#public-timelines-web-search-and-workers))
   - `offline.access` — refresh token
   - `media.write` — image upload for `!cheese`, `!meow`, `!milady`, `!fathom`, `!boobs` / `!ass`, and `!imagine`, Chat video upload for `!video`, and Chat audio upload for `!voice` (classic `dm_image` and Chat `/2/chat/media/upload`). Without it, image and video commands post a link when a URL exists. `!meow`, `!milady` and `!fathom` do not: a failed upload says to try again and does not post a link. `!voice` has no URL; a failed upload says to try again.
5. Copy the OAuth 2.0 client id and client secret into `.env`.

An app-only project bearer cannot read or send DMs. It is used only for Activity list, the Activity stream, and webhook registration (`ACTIVITY_BEARER_TOKEN`).

## 2. Authorize @miladybot669

`BOT_OWNER_ID` is the human owner. That id is always an admin. Do **not** run OAuth as the owner. `BOT_USER_ID` is the bot account's numeric id (optional; if unset, startup uses `GET /2/users/me`).

```bash
npm run oauth
```

Sign in as **@miladybot669**. The helper prints an authorize URL (PKCE, `S256`), listens on the callback, and writes `data/tokens.json` (gitignored), including a refresh token when `offline.access` is granted. A pasted `ACCESS_TOKEN` works for about two hours and then dies unless `REFRESH_TOKEN` is also set.

X rotates refresh tokens. Each refresh returns a new refresh token and invalidates the previous one. The bot writes `data/tokens.json` by creating a temporary file in the same directory (mode `0600`), fsyncing it, renaming it over `data/tokens.json`, and fsyncing the directory. The previous contents are copied to `data/tokens.json.prev` (also mode `0600`) for diagnosis only. That copy is not used to log in. A refresh holds an exclusive `flock` on `data/tokens.json.lock` for the whole exchange: re-read the file inside the lock, call X only if the copy on disk is still the one that needs refreshing, then put the new set on disk before anything uses it. The kernel drops the lock when the process exits, including SIGKILL. A restart does not refresh an access token that is still valid. Refresh runs only when the access token expires within 60 seconds.

A VM snapshot rollback or a disk restore can put an older, already-rotated refresh token back on disk. Atomic writes cannot fix that. Recovery is a fresh sign-in with `npm run oauth`.

When X rejects the refresh token (`invalid_grant` or `Value passed for the token was invalid`), the process appends one log line (`X login expired: re-auth needed (run npm run oauth or the documented OAuth flow)`), writes `data/reauth-needed` (no extension, mode `0600`), and exits `75`. The file is small JSON, written the same atomic way:

| Field | Meaning |
| --- | --- |
| `failed_at` | ISO-8601 time the refresh failed |
| `error` | X `error` / `error_description` text. Never a token |
| `bot_user_id` | Bot user id when the process has one, otherwise `null` |
| `hint` | Re-auth command: `npm run oauth` |

The file is removed after a refresh is saved or after startup login succeeds (`GET /2/users/me`). A monitor that checks the path every few minutes can treat the file as a set/clear signal. `scripts/run-live.sh` does not restart on exit `75`. It checks every 60 seconds and starts the bot again only after `data/tokens.json` changes (mtime or contents hash) or `data/reauth-needed` has been removed. A custom `TOKEN_PATH` stores `reauth-needed` in that file's directory. Set `X_COMBOT_TOKEN_FILE` and `X_COMBOT_REAUTH_MARKER` to those paths so the supervisor waits on the same files.

## 3. Classic group DMs only

Skip this section when the process will run encrypted Chat. Chat being active turns classic `GET /2/dm_events` off unless `DM_POLL=true`.

X has no “add bot to chat” switch. Start a group conversation that includes @miladybot669, confirm that account can see the thread, then `npm start`.

The first poll records a watermark and does **not** replay ~30 days of history (that would mass-welcome and mass-announce leaves). Later polls handle new `MessageCreate`, `ParticipantsJoin`, and `ParticipantsLeave` events in **group** conversations only. 1:1 ids look like `{smaller}-{larger}` and are ignored for moderation. The cursor is compared as a snowflake when the id is numeric, so a deleted watermark still stops at the first surviving event that is at or older than that id. If the watermark cannot be found and nothing newer is in the fetched window, nothing is treated as new.

There is no v2 streaming API for classic DMs. Account Activity (enterprise) is a different product and is not used here.

## 4. Encrypted X Chat

Do this as @miladybot669, after the OAuth step. Chat uses the same user scopes. `GET /2/dm_events` never returns Chat messages.

Classic group DMs and Chat groups share one command layer. A Chat URL id is `g` plus digits (shape only: `g2029561975647150382`). A bare snowflake in `CHAT_CONVERSATION_IDS` or `CHAT_CONVERSATION_DENY_IDS` is rejected at startup.

### Identity, once

**The account already uses X Chat** (the phone or web client registered a public key, and Juicebox holds the private key). Do not mint a second key.

```bash
npm install juicebox-sdk
# CHAT_PIN=… for this start only. Do not commit it.
npm start
```

A successful unlock writes `data/chat-keys.json` (mode `0600`) and logs the public key version only. Stop the process, unset `CHAT_PIN`, and start again. Later starts load the file and do not need the PIN.

**The account has never registered a Chat public key.** Register once. A 429 stops; the script does not retry.

```bash
npm run chat:register -- --confirm
```

That calls `generateKeypairs()`, saves `data/chat-keys.json` (mode `0600`), and `POST /2/users/{id}/public_keys`. Re-running without `--force` reuses the file and skips the POST when that public key is already on the account.

The file is unencrypted private key bytes. It is gitignored. Do not commit it, log it, or paste it. Logs never include `CHAT_PIN` or key bytes. `CHAT_KEYS_PATH` moves the file (default `data/chat-keys.json`).

If both the file and `CHAT_PIN` are set, a file whose public key matches one registered for this user wins. A file that matches no registered key is replaced by the Juicebox unlock. Realm tokens come from `juicebox_config` on `GET /2/users/{id}/public_keys` and are not written into the file.

If a key file exists, `CHAT_LISTEN` is unset, and `CHAT_CONVERSATION_IDS` is empty, Chat turns on by itself (`all`). A failure to open that file falls back to classic group DMs and logs the error. Setting `CHAT_PIN` or `CHAT_LISTEN` makes a bad identity fail startup instead of falling back.

### Member public-key cache

Decrypt needs each member's `GET /2/users/{id}/public_keys` result, and that route is rate limited. A successful response is kept in memory and written to `data/chat-remote-keys.json` (mode `0600`). That file is not `data/chat-keys.json`. Juicebox unlock and the identity file are unchanged. Realm tokens from `juicebox_config` are not written into the cache.

A restart reads the cache before any public_keys request. Cached users are not fetched again until the entry is 24 hours old (1 hour when that account had no keys) or the entry does not parse. A decrypt error that names a signing key, a public key, or a missing key version can ask for one more fetch, and only once the cached fetch is at least 15 minutes old. An ECDSA or signature-verification failure (`ECDSA mismatch`, `Signature verification failed`, or `Message signature verification failed`) refreshes that sender's public keys immediately, retries the decrypt once, and then waits the same 15 minutes before another fetch for that sender. That extra fetch does not repeat until the gap has passed, so a conversation that cannot be decrypted does not poll public_keys on every failure. A message that still fails verification is remembered by its ciphertext hash and sequence id. Later polls skip the refresh and the decrypt until that sender's signing keys change. The envelope sender and sequence id stay available, so a muted member's undecryptable message can still be deleted. Decrypt itself runs on a worker thread. Each call is given that conversation's members plus the page's senders, not the whole cache. The full cache is used only after a no-matching-key or verification error, and only inside the worker. A 429 or 402 does not write an empty entry. If a cached copy exists, decrypt keeps using it through the Retry-After window instead of stalling with an empty cache. `!status` still reports the in-memory counts and does not fetch.

`CHAT_REMOTE_KEYS_PATH` moves the file. The default is `data/chat-remote-keys.json`, beside `CHAT_KEYS_PATH`. Delete it to force a refetch. It is gitignored. Do not commit it.

Startup logs one INFO line with the cache size and the newest `fetched_at`. A restart sets the last successful fetch time from that timestamp, so `!status` is right before this process has fetched anyone. Later INFO lines summarize `GET /2/users/{id}/public_keys` at most once every `CHAT_PUBLIC_KEYS_SUMMARY_MINUTES` (default 60). The line looks like `public_keys: 37 ok, 0 failed in the last 60m; last success 2026-10-08T20:22Z; 430 users cached`. A window with no fetch is not logged. The summary does not include user ids, key bytes, or tokens. A failed fetch is still warned on its own, as before.

`!purge` keeps a short list of recent message ids (event id, conversation, sequence id, sender, time) in `data/chat-recent-messages.json`, also mode `0600` and beside the identity file. Message text is not written there. A restart loads the file so purge can still see messages the bot already handled. `CHAT_RECENT_MESSAGES_PATH` moves it. It is gitignored. Do not commit it. The documented send response has no `sequence_id` field (only `encoded_message_event`). When that JSON includes a sequence id, or decrypt of `encoded_message_event` yields one, or Activity `chat.sent` carries one, it is stored on the row for the client message id so the bot's own reply can be deleted.

Conversation keys recovered while decrypting are stored in the same file so a restart can send Chat text and media before the next KeyChange. Those bytes decrypt the group, so they stay in this mode `0600` file and are not logged. Every version this process can unwrap is kept. Outbound messages use the newest. A file written by an older build (one version per conversation) still loads. `chat:rotate` still requests member keys when the API is not in backoff, and uses a non-empty cached list if that request is rate limited.

### Which groups

| `CHAT_LISTEN` | `CHAT_CONVERSATION_IDS` | Result |
| --- | --- | --- |
| unset | empty, and a key file or `CHAT_PIN` exists | Every encrypted group this account is in |
| unset | one or more `g…` ids | Allowlist. Only those groups |
| `all` | ignored | Every encrypted group. Clears a leftover allowlist without editing the id list |
| `allowlist` | required | Only those ids. Startup throws if the list is empty |
| `off` | ignored | Chat stays off, even when a key file exists. Classic DMs follow `DM_POLL` |

`CHAT_CONVERSATION_DENY_IDS` skips groups in either mode. 1:1 Chat ids are never moderated.

A host that already has `CHAT_CONVERSATION_IDS` set **keeps the allowlist** until that variable is cleared or `CHAT_LISTEN=all` is set. This repo does not edit a live `.env`.

Discovery in `all` mode:

- **Activity.** `chat.received` for a new `g…` id is decrypted and handled immediately. These events register the group for the catch-up poll when they name a `g…` id and carry no ciphertext: `chat.conversation.join`, `chat.conversation_join`, `chat.conversation.member_added`, `chat.conversation.member_removed`, `chat.conversation.admin_added`, `chat.conversation.admin_removed`, and `chat.update.group_name`. `chat.sent` is not moderated. When that echo carries a sequence id (or decrypt of it does), the id is stored on the matching outbound message so `!purge` can delete the bot's own reply.
- **Inbox.** `GET /2/chat/conversations` lists groups the account is already in. The first pass reads up to 3 pages of 50. Later refreshes read one page. The refresh is **1 minute** without Activity and **10 minutes** when Activity is on. A 404 or 410 disables inbox listing; Activity and already-watermarked groups remain. A 429 or 402 backs off and does not also pull every group's events in that tick.
- Once more than 8 groups are known, each catch-up tick reads newly seen groups first, then a rotating handful (8 reads per tick). An allowlist, and any set of 8 or fewer, is polled in full every tick.

A catch-up poll that gets **404 not-a-participant** (or conversation-not-found) stops reading that group for 6 hours. The skip is in memory for this process. The inbox keeps listing a group this account has left, so a later inbox refresh does not clear the skip or repeat the warning. An Activity event for the same group checks membership before decrypt. `chat.received` and `chat.sent` do this on the push itself: a successful member read clears the skip and that event is handled immediately, including when the bot was removed and then added back. If X still says this account is not a participant, the 6-hour poll skip stays and further Activity events wait 60 seconds before another membership check, so a removed group is not looked up on every push. A join or member signal with no ciphertext still registers the group and clears the skip; the catch-up poll does the next read.

The first sight of a group **seeds a watermark and does not replay history**. Restarting does not replay: known groups are remembered from `chat_events:<id>` watermarks. Allowlist mode polls the allowlist only; remembered ids outside that list are not picked up.

A decrypted group change with members removed posts `@{username} has left` in that chat (`@handle` when known, otherwise the display name, otherwise `someone`). That change arrives on `chat.received` or the catch-up poll. chat-xdk 0.8.1 nests it as `change.changeType` `membersRemoved` and `change.memberIds` (0.5.0 used `change_type` and `member_ids`). A `chat.conversation.member_removed` signal with no ciphertext only registers the group; the poll decrypts the same change. The bot skips its own id. Activity and the poll share one announcement, and a restart does not replay it.

### Authorizing a new encrypted group

Seeing a group is not the same as moderating it. On a new encrypted Chat group the bot still seeds `chat_events:<id>` so older messages are not replayed. Activity push still arrives, and the catch-up poll reads that group at most once a minute so `!auth` can land when Activity is off. It does not welcome, announce leaves, run bang commands, call the LLM, post media banks, apply filters or flood mutes, or award XP in that chat until the owner authorizes it. Decrypted history and media backup also wait for `!auth`. Other people's messages, and the owner's messages other than `!auth`, get no reply.

Send `!auth` from the account whose numeric id is `BOT_OWNER_ID` (Matt). The text is case-insensitive and may have surrounding whitespace (`!AUTH`, `  !auth  `). `!auth please` and `/auth` do not count. `ADMIN_IDS` and users added with `!admin add` cannot authorize a group, and the bot does not answer them. After a successful `!auth`, the bot confirms in that chat and moderates it like any other group. The id is stored in SQLite `chat_authorizations` and survives restarts. The `!auth` bang is deleted after 15 minutes when the API allows. The confirmation stays in the chat. The SQLite row is the audit that the group was authorized.

**Groups already being moderated are grandfathered.** The first time the database is opened after this rule, every existing `chat_events:<g…>` watermark is copied into `chat_authorizations`. A watermark written after that one-time pass does not authorize the group. That keeps current chats working without locking the owner out. Classic group DMs are not gated.

### Key rotation

Auto-listen does not rotate keys. If this account was added **before** its public key was registered, it cannot decrypt. The log names the group and the command. Run it yourself:

```bash
npm run chat:rotate -- gYOUR_GROUP_ID --confirm
```

**Rotate aborts if any current member has no public key.** It lists members, then `GET /2/users/{id}/public_keys` for each one (one at a time; a 429 backs off and does not treat that member as keyless). An empty key list for any member stops the command before it posts, so that person is not locked out. Every member must have opened X Chat and registered a key, or be removed from the group, before rotate can finish. Rotate does not remove members. Skip it when the bot was added after its public key was already on the account.

**One account can have two Chat identities.** `data/chat-keys.json` is the key this process can decrypt with. Opening X Chat in a browser, or unlocking Juicebox with a new passcode, registers a **newer** public key on the same account. chat-xdk wraps a conversation key to only the newest public key it is given for each user. Rotate submits the **loaded** key (the file, or the Juicebox key `CHAT_PIN` unlocked), not whatever `latest` the API returns. If those versions differ, rotate **refuses** unless you pass `--force`:

```bash
npm run chat:rotate -- gYOUR_GROUP_ID --confirm --force
```

`--force` wraps the key this process holds. The newer browser key will not read messages under that conversation key. Prefer one `CHAT_PIN` unlock of the Juicebox key the browser registered.

### Poll, Activity, watermarks

Two paths feed the same command layer. They are not exclusive.

**Catch-up poll** — `GET /2/chat/conversations/:id/events`. Default interval is `poll.interval_ms` (12000). On a busy group set `CHAT_POLL_INTERVAL_MS=30000` until Activity is on. Quiet polls double the wait up to `CHAT_POLL_IDLE_MAX_MS` (default 120000) and snap back when a new event arrives. That wait is measured start-to-start: the next tick is scheduled for the remainder of the interval after the tick's own work, and a tick that already ran longer than the interval starts the next one as soon as it finishes. Ticks never overlap. Groups in one tick are read together, `CHAT_POLL_CONCURRENCY` at a time (default 4, max 8). Each tick logs the real gap since the previous start (`Chat poll interval …ms (configured …ms)`). While Chat is active, classic `GET /2/dm_events` is skipped unless `DM_POLL=true`. With Activity enabled, the catch-up interval is the value saved in the owner's private menu. With no saved value, it is `CHAT_POLL_INTERVAL_MS` when that is set, otherwise 5 minutes (`activity.poll_interval_ms`, 300000). The idle stretch is off so the catch-up stays on that interval. The choice is stored in the bot database, so a restart and an automatic update keep it. The menu accepts 30 seconds through 15 minutes. A new value is used on the next check, with no extra restart, including when `CHAT_POLL_INTERVAL_MS` is set. A rate-limit wait already in progress is left alone. With no saved menu value, `CHAT_POLL_INTERVAL_MS` still wins over the YAML default, including a value outside the menu range. A non-numeric or non-positive value is ignored. Use default clears the saved value, and the next check uses that variable, or the YAML default when the variable is unset. While Activity is off, the menu value is kept and starts after Activity is enabled and the process restarts. Shorter than 30 seconds would read every group's events too often. Longer than 15 minutes would leave a missed welcome waiting long enough that catch-up is effectively off. There is no off switch. A 429 or 402 still waits out the backoff after the failure.

**Activity push** — `chat.received` over a stream or a webhook, so back-to-back commands do not wait on the poll. Same scopes as OAuth. No extra scope.

Each Chat conversation stores `chat_events:<id>` in SQLite `watermarks`. The first poll records the newest event id and does not run commands already in the thread. After that, the cursor moves only through events that decrypted. The poll walks newest-first and stops at the stored id, or at the first numeric event id or `sequence_id` that is at or older than that watermark (`BigInt` snowflake order). A deleted watermark, including a deleted bot announcement, does not make the rest of the fetched window "new". If the watermark is missing and no newer event exists, the poll treats nothing as new and reseeds the cursor to the newest event still listed. A delete tombstone is just another event in that order; it does not reopen older history. Live handlers also skip posts, replies, mute deletes, and command cleanup for events older than `poll.live_event_max_age_ms` (default 30 minutes). History and membership are still recorded. One poll logs `skipped N stale events` when that happens. Mute suppression and command cleanup share `poll.max_destructive_deletes` per chat (default 20 per `poll.destructive_delete_window_ms`, default 60 seconds). One chat filling that window does not pause deletes in another chat. `poll.max_destructive_deletes_process` (default 60) is the process-wide ceiling so a replay cannot fire hundreds of deletes. A newer ciphertext that fails to decrypt stays in place and is retried, which is how a KeyChange the process could not verify yet gets another chance once signing keys load. One exception: a muted member who is not an admin is deleted even if decrypt still fails, when the envelope has a sender id and a sequence id X will accept. `sequence_id` is that id when it is present. Activity `chat.received` usually has a UUID `id`, `sender_id`, `created_at`, and `encoded_event`, and no `sequence_id`. A numeric event id (`/^\d+$/`) is the snowflake and is used for the delete. A UUID is matched to one `GET /2/chat/conversations/:id/events` page by the same `encoded_event`. A row with a different ciphertext is a different message and is not used. A row with no ciphertext can still match the same sender and the closest `created_at` within 5 seconds. The snowflake is that page's numeric `id`. If nothing matches, the Activity event stays unresolved and the catch-up poll deletes it when the events list shows the numeric id. The poller already holds that page, so it does not fetch it again. A 429 or 402 backs off and does not retry in a loop, and a snowflake already deleted is not posted twice. A skip (no sender, no event id, not authorized, sender is an admin, not muted, no resolvable id, lookup failed, backoff) is logged with that reason. A placeholder history row is kept (empty text) and stamped `deleted_by='mute'` when X accepts the delete. The row stays in history. The cursor then moves past that event. Someone who is not muted is not deleted, and their failed decrypt still holds the cursor. Admins are not deleted. Mute stays forward-only: messages already in the chat are not deleted. A decrypt failure that is not a missing conversation key, including an ECDSA mismatch, logs the conversation, the event id, the sender id, and the time, once per event. A message encrypted with an older conversation-key version is decrypted with the saved key for that version. If that version is missing, the poll fetches at most one older events page for that conversation (KeyChange blobs included) and retries. Each conversation and key version is fetched at most once until its cooldown expires. A failure, or a page that does not contain the version, is recorded in `data/chat-remote-keys.json` and waits 6 hours, then 12, then 24 hours. Later polls that see the same undecryptable events do not fetch again during that wait, including after a restart. A `public_keys` rate limit uses the existing API backoff and does not start that cooldown. After several misses, or when older pages are exhausted and the version still will not unwrap, the cursor moves past that ciphertext and one warning names the conversation, sender, time, and key version. Decrypt failures are otherwise logged at most once a minute per conversation. History wrapped to a different device holds the cursor until you rotate onto the key this process holds, or those attempts run out.

`processed_events` records event ids the engine has already handled. Activity and the poll can both see the same message; the second pass is a no-op. Leave lines use a second key so the two paths do not announce the same departure twice.

An Activity `chat.received` that decrypts is handled immediately. If that conversation has no watermark yet, the watermark is set to that event, so older history is not replayed and anything newer can still be polled. A failed decrypt does not set the watermark, unless it is the muted-member delete above, which does. A group learned only from a join signal or the inbox list gets its watermark on the first poll, which does not replay.

A VM resume runs that catch-up immediately. It reads history for the most recently active encrypted group already being tracked, chosen by the latest Activity arrival or command time. `CHAT_WAKE_MAX_GROUPS` is that cap (default 1), so a resume makes one history call. The other groups stay on the normal poll rotation. Commands from the last 30 minutes are answered. Older commands are marked handled and skipped, so a long pause does not reply to a backlog. `CHAT_WAKE_COMMAND_MAX_AGE_MINUTES` changes the window. The first 429 or 402 stops the wake, sets the existing rate-limit backoff, and makes no further history calls until that wait ends. A backoff that is already running skips the one history call and does not add a retry. A command Activity or an earlier poll already handled is not answered again. One info line per wake reports how many commands were answered, skipped as stale, and skipped as already handled, and how many groups were checked and deferred. It does not include message text.

**Stream**

```bash
ACTIVITY_ENABLED=true
ACTIVITY_TRANSPORT=stream
ACTIVITY_SUBSCRIBE=true
ACTIVITY_BEARER_TOKEN=your-app-only-bearer
```

On startup the bot lists `GET /2/activity/subscriptions` with the **app-only** bearer. That call returns 403 with the user access token. If `chat.received` for this bot is missing, it creates the subscription with `POST /2/activity/subscriptions` using the **user** access token. The app-only bearer cannot create `chat.received`. The body asks for group conversations:

```json
{
  "event_type": "chat.received",
  "filter": { "user_id": "BOT_USER_ID", "qualifiers": { "conversation_type": "group" } },
  "tag": "x-combot chat.received"
}
```

If X rejects the group qualifier (HTTP 400), it retries without it. HTTP 409 is treated as “already exists”. `ACTIVITY_BEARER_TOKEN` is required for list and for `GET /2/activity/stream`. The user token is forbidden on the stream. The stream does not replay history. Events outside the listen policy are ignored.

The stream is its own HTTP/2 connection. Polls and sends stay on the shared client. A reconnect aborts the request and destroys that session, then opens a new one. Only one stream loop runs, so a second socket is not left open. The reader parses each line onto a queue and keeps reading. Handlers, including decrypt, do not stall the socket. Blank keepalive lines count as bytes.

Every connect, including a reconnect, requests `backfill_minutes=2`. If X answers 400 because the app is not authorized for backfill, the bot reconnects without it and stops asking; the Chat poll then covers any gap. Events already handled are dropped by `processed_events` and by sequence id. The same connect checks that `chat.received` for this bot exists and is not expired or expiring within 10 minutes. A missing or expiring subscription is created again. A subscription with no `expires_at` does not expire.

Late replies were not a stalled HTTP/2 window. chat-xdk `decryptEvents` checks every signing key it is given, on the main thread. That work runs on a worker. The package is pinned at 0.8.1 (no caret). 0.8.1 reads messages sealed with `contents_encryption_version` (signature version 10) and still checks signing keys on every call: `setCacheKeys` caches conversation keys, not that ECDSA work. The stream reconnects when the socket itself goes quiet:

- No body byte, keepalive included, for `ACTIVITY_STREAM_BYTE_STALE_MS` (default 60000, 60 seconds) reconnects once. A quiet room that is still receiving keepalives stays up. There is no "chat was active in the last 15 minutes" check. `0` turns this check off.
- `ACTIVITY_STREAM_RECYCLE_MS` (default 1800000, 30 minutes) drops the session on a timer even when keepalives are still arriving. `0` turns recycle off.
- A catch-up poll that handles a message the stream should already have delivered (created after the socket connected, and older than `ACTIVITY_STREAM_MISS_GRACE_MS`, default 15000) reconnects immediately. The same message is handled once: Activity and the poll share `processed_events` (event id, sequence id, aliases).
- `ACTIVITY_STREAM_HEALTH_LOG_MS` (default 180000) logs seconds since the last event, the last keepalive, the last poll, the poll interval, and the event-loop delay p99 and max for that window. A p99 or max over 2 seconds is also warned. `0` turns the line off.

The log line is `stream stale: no bytes for Xs, reconnecting` when the socket is actually quiet, or the poll-miss wording, both at WARN. The planned 30-minute recycle is INFO: `stream recycle: planned reconnect after Xs`. Reconnect uses the same backoff as a dropped socket. A message both paths see is not processed twice.

**Webhook**

X must reach a public **HTTPS URL with no port**. This process listens locally, answers `GET ?crc_token=` with HMAC-SHA256 of the token keyed by `CLIENT_SECRET` (`sha256=<base64>`), and checks POSTs against `X-Twitter-Webhooks-Signature-OAuth2` (or the legacy signature header) over the raw body.

```bash
ACTIVITY_ENABLED=true
ACTIVITY_TRANSPORT=webhook
ACTIVITY_WEBHOOK_PORT=8080
ACTIVITY_WEBHOOK_PATH=/webhook
ACTIVITY_WEBHOOK_URL=https://your-domain.example/webhook
```

The listener binds `127.0.0.1` by default. Set `ACTIVITY_WEBHOOK_HOST` only when a reverse proxy on another interface must reach it. A signed POST is written to a spool beside the database before the `200`, and unfinished bodies are replayed on the next start.

`ACTIVITY_TRANSPORT=both` runs the stream and the webhook server. Register the public URL with the app-only bearer:

```bash
curl -X POST "https://api.x.com/2/webhooks" \
  -H "Authorization: Bearer $ACTIVITY_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://your-domain.example/webhook"}'
```

Auto-subscribe does not set `webhook_id`. Events still arrive on the stream when that connection is open. To deliver only to the webhook, create the subscription yourself with `webhook_id` and set `ACTIVITY_SUBSCRIBE=false`. Point a reverse proxy at `ACTIVITY_WEBHOOK_PORT`. X will not call `http://127.0.0.1:8080`.

Sending a reply, key registration, key rotation, the slow catch-up poll, `GET /2/dm_events` when `DM_POLL=true`, and the Activity stream itself can still return 429 or 402. The bot waits those out. A 429 on send delays that one reply. The next inbound command is not stuck behind a 12s poll while the stream is connected. A freeform `@bot` / `!ask` / reply to the bot runs off the stream read loop, the same way `!video` does, so a long answer does not stall the next event.

## Commands

`/` is an alias for `!`. Every in-chat reply to a command tags the sender (`@handle` when that account has one, otherwise their display name) and, in encrypted Chat, is an `encryptReply` under that command message. The handle is a mention entity. `encryptReply` embeds the parent raw event, and a reply that is itself a reply already contains its parent, so a back-and-forth chain grows until X returns 400 `Message is too large` (a third blackjack action is enough). `CHAT_REPLY_EVENT_MAX_BYTES` (default 4096) skips that embedded event and sends the sequence id, sender, and preview text instead. The mention stays. If X still says the message is too large, the bot retries once with the sequence id and preview only, then once as a normal message with the same text, and logs one warning that does not include the message. Classic group DMs have no reply field, so the same `@handle` is only the start of the text. Media from `!imagine`, `!video`, `!voice`, `!cheese`, `!meow`, `!milady`, `!fathom`, and the adult commands uses that label as the only caption. Admin warn DMs go to the admin's inbox, so those stay unthreaded. Welcome and leave lines already name the member and are not command replies, so they stay as written.

User command messages auto-delete after 15 minutes when the API allows. A muted member's command is deleted immediately instead, and is not run. Mute does not delete messages that were already in the chat. Bot replies stay. That is every public command on the `!help` list, including `!help` itself, `!rules`, the games, `!ask` / `!summarize` / `!analyze`, `!request`, `!imagine`, `!video`, `!voice`, `!cheese`, `!meow`, `!milady`, `!fathom`, `!troll`, `!roast`, `!darwin`, `!lastwords`, `!obituary`, `!finalboss`, `!linkroast`, `!xp`, `!top`, and `!boobs` / `!ass`. `/` forms are the same commands. The bang line is what gets removed. The delivered content stays: help text, pictures, video, voice notes, game posts, `!ask` answers, roasts (`!roast`, `!troll` replies, `!linkroast`), and `!status`. Admin bangs such as `!warn` and `!purge` drop the same way; the confirmation stays, and the warn, mute, note, and `!auth` rows in SQLite stay. `!purge` deletes the messages it can immediately. The `!purge` line itself is not one of those messages and still waits for this timer. A restart drops timers that have not fired, so that bang stays in the chat. Classic group DMs can delete only events this account sent (`DELETE /2/dm_events/:id`), so the member's command is left in place and the skip is logged. Those DMs also have no reply field, so there is no parent thread to orphan.

Encrypted Chat still posts the bot reply immediately as an `encryptReply` under the command, with the `@handle` mention. Fifteen minutes later the cleanup calls `POST /2/chat/conversations/:id/messages/delete` with `delete_for_all` and only that command's `sequence_id`. The id is read then from local history and `chat_message_index`, not from the value saved when the command arrived. A delete HTTP 400 is logged with the posted `sequence_ids` and `delete_message_action` (not the signature or keys) and retried once with the events-list sequence id when that id is different. The body does not include the reply's sequence id and does not send `media_hash_keys`. Chat delete removes the listed sequences only. The reply is its own message: `encryptReply` copies a `replying_to_preview` into the reply when it is sent, and the reply keeps its own text, mention entity, and media. Deleting the command does not delete or hide that reply. After the parent sequence is gone, the quote strip on the reply can show the command as deleted. The reply bubble stays in the chat with its text, pictures, and `@mention`. A command with no sequence id is skipped and logged. The `!auth` bang is deleted on that timer. The confirmation stays in the chat. The `chat_authorizations` row is what keeps the group unlocked.

In chat, bare `!help` is the short list in `help_short` (`config/default.yaml`). `!help all` and `!commands` print the full `help` text, which is the list below. Later sections are the full behavior. `!set help` replaces that full list only, not the short menu.

**Fun**

| Command | |
| --- | --- |
| `!troll @user` | Add them to this chat's troll list. `!troll all` roasts anyone who talks here. `!troll` shows troll-all and who is named. `!untroll @user` removes one. `!untroll all` clears the list and troll-all. See [Troll mode](#troll-mode) |
| `!roast @user` | One dunk. Does not turn on `!troll`. See [Roast](#roast) |
| `!darwin` | One cartoon “how they went out” bit. Looney physics only. No real-world methods. No XP. See [Cartoon bits](#cartoon-bits) |
| `!lastwords` | One dramatic or dumb last line. Original. No XP. See [Cartoon bits](#cartoon-bits) |
| `!obituary` | A short fake roast obituary. `@user`, a reply, or the requester. No XP. See [Cartoon bits](#cartoon-bits) |
| `!finalboss` | One ridiculous video-game boss goes down. No XP. See [Cartoon bits](#cartoon-bits) |
| `!linkroast on` | One short vulgar roast (1–2 sentences, about 200 characters) of any link or shared post, no XP (`!linkroast off`). Skips links replied to the bot or aimed at the bot. One roast per message. See [Link roast](#link-roast) |
| `!xp` / `!top` | Your level, or the leaderboard. Reply `+` or `-` on a message. See [XP](#xp-and-levels) |

**Chat**

| Command | |
| --- | --- |
| `!rules` | Group rules |
| `!ask <question>` | Ask the bot. Also `@botname …`, or a reply to one of the bot's messages. Can read a public X timeline and search the web. A complex ask uses up to 5 in-bot workers. See [Public timelines, web search, and workers](#public-timelines-web-search-and-workers) |
| `!summarize` | Recap this chat |
| `!analyze` | Ask about this chat |
| `!request <idea>` | File a feature (`!featurerequest`). A few questions, then it is sent on. See [Feature requests](#feature-requests) |
| `!<made-up>` | Short LLM joke when the model is on. Real commands, including `!admin`, do not take this path |

If X Chat rate-limits `!ask`, `@bot`, `!summarize`, or `!analyze`, the bot says so in that chat (tagging the requester) and retries. `!ask` and `@bot` still answer without group history when that read keeps failing. See [LLM replies](#llm-replies).

**Media**

| Command | |
| --- | --- |
| `!imagine <prompt>` | Image on grok.com/imagine. See [Imagine](#imagine). When the operator switch is off, one line and no browser or API call. See [Turning Imagine off](#turning-imagine-off) |
| `!video <prompt>` | Short video on grok.com/imagine. See [Video](#video). Same operator switch, separate from image |
| `!voice` | Speak a line: Girl 1 through Girl 10. See [Voice](#voice) |
| `!boobs` | Chest photo from the saved bank (off until enabled). Does not open grok.com/imagine. See [Adult photos](#adult-photos) |
| `!ass` | Butt photo, same switch |
| `!cheese` | A few kitten photos and cheese photos. Extra words are ignored. See [Kitten and cheese photos](#kitten-and-cheese-photos) |
| `!meow [n]` | n cute kitten photos in one message (max 100). Bare `!meow` posts one. See [Meow](#meow) |
| `!milady [n]` | n Milady memes in one message from the memedepot bank (max 100). Bare `!milady` posts one. A message that contains milady posts one too. See [Milady memes](#milady-memes) |
| `!fathom` | One random Fathom Lines image. See [Fathom Lines](#fathom-lines) |

**Games** — `!games` prints how to play. Aliases such as `!flip`, `!eightball`, and `!bj` stay live and are not repeated here.

| Command | |
| --- | --- |
| `!dice` | Roll (1d6, or `2d20`). See [Games](#games) |
| `!rps` / `!coinflip` / `!8ball` | Rock-paper-scissors, a coin, a magic 8-ball |
| `!minesweeper` | 5×5 or 7×7 |
| `!wordle` / `!anagram` / `!scramble` / `!guess` | Word and number rounds |
| `!higherlower` / `!wouldyourather` / `!truthordare` | Cards, a vote, a prompt |
| `!tictactoe` / `!connect4` / `!duel` / `!hangman` / `!story` | Play with someone |
| `!slots` / `!blackjack` / `!poker` / `!roulette` / `!crash` / `!trivia` | Casino and quiz. An open round also takes a letter, `!a`, or a short phrase |
| `!ship` | Two people in this chat. `@handle` or a display name |
| `!grow` / `!dick` | Daily size change, once per person per chat per UTC day. See [Daily size](#daily-size) |
| `!dtop` | This chat's sizes. Not the XP board (`!top`) |
| `!size` | Your size, streak, and fight record |
| `!dod` | Dick of the day. A random player who grew in the last 7 days |
| `!pvp` / `!fight` | Open a fight for a bet in centimeters. Someone else `!pvp accept`s |
| `!loan` / `!borrow` | Reset a negative size. Confirm with `!loan yes` |

`!admin` is the admin list for the owner, `ADMIN_IDS`, and per-group admins. Anyone else gets the same deny as other mod commands. `/admin` is the same. `!admin add` and `!admin remove` still change the allowlist.

Admins are `BOT_OWNER_ID`, anyone in `ADMIN_IDS`, and users added with `!admin add` for that group. `BOT_USER_ID` is not an admin by itself. `!help` does not list the commands below. Bare `!admin` shows a short list to an admin or the owner. Anyone else gets `That command is limited to configured admins.` This table is the full reference. `!auth`, `!status`, `!ops`, `!backup`, `!halloffame all`, `!version`, `!update`, `!rollback`, `!updates`, and `!announce` are owner-only: only `BOT_OWNER_ID` can send them. Anyone else, including `ADMIN_IDS` and per-group admins, is ignored.

| Command | Behavior |
| --- | --- |
| `!auth` | Owner only (`BOT_OWNER_ID`). Exact `!auth` (any case, optional surrounding spaces) authorizes a new encrypted Chat group and confirms in chat. Anyone else is ignored, including `ADMIN_IDS`. Groups that already had a Chat watermark are already authorized. Classic group DMs do not need it. See [Authorizing a new encrypted group](#authorizing-a-new-encrypted-group) |
| `!status` | Owner only (`BOT_OWNER_ID`), same gate as `!auth`. `ADMIN_IDS` and per-group admins are ignored and get no snapshot. Health snapshot for this process: uptime, Chat and Activity, public_keys backoff and last success, LLM, Imagine (`browser` or `api`, plus image and video on or off), this chat's welcome flag, troll list, and linkroast switch, and the version as `vX.Y.Z` plus the short commit. The version string is `package.json` `version`. No secrets. See [Status](#status) |
| `!version` | Owner only. The running version (`vX.Y.Z` and the short commit) and the public notes for it. Internal notes are sent to the owner, not the group |
| `!update` | Owner only. Queues an update. The timer outside the bot process builds it, checks health, and restarts once. Check output stays on the host and is not included in alerts |
| `!rollback` / `!rollback 1.1.0` | Owner only. Queues a rollback to the previous saved build, or to a version or commit that is still saved. A rollback pauses automatic updates |
| `!updates pause` / `!updates resume` | Owner only. Pause or resume automatic updates |
| `!announce on` / `off` / `preview` | Owner only. Group release notes are on by default. Preview shows the public text and does not post it |
| `!ops` | Owner only. Same summary as the console screen: uptime, stream, disk, and errors. No secrets |
| `!backup` | Owner only. Runs the configured backup command and reports success or failure |
| `!halloffame all` | Owner only. Past season winners in every group |
| `!warn @user [reason]` | Count a warning. At the limit: soft-mute and notify admins |
| `!warns @user` | Show the count |
| `!unwarn @user` | Remove one warning |
| `!kick @user [reason]` | Warn + soft-mute + notify. No API kick |
| `!mute @user [minutes]` | Local soft-mute for 6 hours when minutes are omitted. New text, media, replies, reactions, and edits are deleted as they arrive, including when decrypt fails. The fallback runs on the first failure and does not wait for a signing-key refresh. Admins are exempt. Messages already in the chat stay |
| `!unmute @user` | Clear it |
| `!audit [n]` | Owner, `ADMIN_IDS`, and per-group admins. Recent moderation actions in this group (`!auditlog` is the same). Default 10, max 30. Each row is time, action, who did it, the target when there is one, and success or the error (including a delete HTTP 400) |
| `!del [event_id]` | Classic DMs: own events only. Chat: `delete_for_all` for own messages, or others' when this account is a group admin. A numeric id is a sequence id. UUID message ids are not accepted. With no argument, Chat uses the last user message this process saw |
| `!purge <n>` | Delete the last n live messages, newest first. Not oldest-first. n is any positive integer (hard cap 100). Already-deleted ids are skipped and evicted from the recent-id window, so a second purge does not resubmit them. A 400 on an id this process already stamped is "already gone" and does not count toward n. History keeps paging (up to 25 pages of 100) until n live messages are deleted or history runs out. The `!purge` line is deleted too and is not one of the n. Bot lines posted while the command runs are deleted; the result line stays. Classic DMs: `DELETE /2/dm_events/:id` succeeds only for events this account sent. Encrypted Chat sends `delete_for_all` in batches of 100. The reply says deleted vs failed, plus rate limit, missing sequence id, or a real permission error. A successful batch is logged with the count and truncated ids |
| `!note` / `!note key` / `!note key text` | List or save a note |
| `!get key` | Read a note |
| `!set <key> <value>` | Per conversation. Keys: `welcome_enabled`, `welcome_text`, `leave_enabled`, `leave_text`, `rules`, `help`, `flood_max_messages`, `flood_window_ms`, `flood_mute_ms`, `warn_limit`, `auto_mute_ms`, `llm_enabled`, `llm_allow` (`everyone`\|`admins`), `llm_context_mode` (`none`\|`recent`\|`full`\|`conversation`), `llm_recent_messages`, `llm_reply_wake` (`on`\|`off`), `xp_enabled` (`on`\|`off`). `flood_max_messages` of `0` or less, or `flood_window_ms` of `0`, disables flood for that conversation |
| `!settings` | Show this conversation's settings. The flood line says `off` when it is disabled, and always notes that `0` disables flood |
| `!admin add\|remove @user` | Per-group admin allowlist |
| `!admins` | List admins |

**Reply to target.** `!warn`, `!warns`, `!unwarn`, `!kick`, `!mute`, `!unmute`, `!admin add`, and `!admin remove` can use the author of the message you reply to when you leave the user off. `!del`, `!note`, `!purge`, and the public commands do not.

1. An explicit user (`@name`, `name`, or a numeric id) wins, including when that lookup fails. There is no fall back to the reply.
2. With no user argument, a reply uses that sender.
3. With neither, the bot answers `Who? Reply to their message, or pass @user.`

Encrypted Chat puts the sender on the decrypted message (`replying_to_preview.senderId`). Mod commands trust it only when chat-xdk sets `replyPreviewValidation` to `valid`. An `invalid` or missing verdict is ignored, so a forged preview cannot redirect a warn or kick. Classic `GET /2/dm_events` has no reply-to sender. `referenced_tweets` is a post linked in the text, not the author of a DM. Replying to your own message targets you.

## XP and levels

On by default for every moderated group. `XP_ENABLED=false` forces it off. `!set xp_enabled off` turns one group off. Stats are per conversation and per user (`user_xp`).

The bot's own messages never earn XP. Messages that start with `!` or `/` do not earn passive XP. A message that is only `+` or `-` does not either.

Levels use ComBot's default cumulative thresholds: 0, 100, 235, 505, 810, 1250, 1725, then `f(n) = 2*f(n-1) - f(n-2) + 35` when `n` is even and `+ 135` when `n` is odd. The cap is level 200. Level 0 is the floor.

Passive awards are fixed, not ComBot's random 1–12: **10 XP** per message, **5 XP** per reaction. Each user has a separate cooldown for messages and for reactions (`xp.cooldown_ms`, default 60 seconds). `0` disables that cooldown. Crossing one or more levels posts one line: `@handle leveled up to level N!`

Chat reactions arrive as `contentType` `reaction` (add) or `reactionRemoved`. Adds award `xp_per_reaction` on that cooldown. Removals and edits are ignored. Classic `GET /2/dm_events` does not include reactions. `xp.reactions_enabled: false` ignores reaction events even on Chat.

Reply `+` / `-` changes **level**, not a separate score. Any member may do it. It does nothing without a reply target, and you cannot `+` or `-` yourself.

- `+` sets XP to the threshold of the next level (one level, even if they were partway through).
- `-` sets XP to the previous level's threshold. Level 0 stays at 0 XP.
- Level 200 is the cap.
- The line is `@giver gave @target a level! (now level N)` or `@giver removed a level from @target (now level N)`.

The same giver can change the same target only once per `xp.level_grant_cooldown_ms` (default 1 hour). A no-op does not start that timer. `0` turns the timer off. `xp.level_grant_enabled: false` leaves `+` / `-` as ordinary messages.

**Who the reply points at.** The bot prefers the sender it already stored for that sequence id or message id (messages it has processed in this conversation). A verified preview is used only when it has not seen that message. An unverified preview alone is ignored. Classic group DM events have no reply field, so `+` / `-` there only works when an event already carries `replyTo`. The public DM payload this bot reads does not.

| YAML (`xp:`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. `XP_ENABLED` overrides it. `!set xp_enabled off` overrides it per group |
| `xp_per_message` | `10` | Passive XP. `0` awards none |
| `xp_per_reaction` | `5` | Passive XP for a reaction-add |
| `cooldown_ms` | `60000` | Per-user gap, separate for messages and reactions |
| `reactions_enabled` | `true` | Honor reaction-add events |
| `level_grant_enabled` | `true` | Honor reply `+` / `-` |
| `level_grant_cooldown_ms` | `3600000` | Per giver→target gap after a level actually changes |
| `leaderboard_size` | `10` | Rows in `!top` (clamped to 1–25) |

`!xp` with no XP yet reports level 0, 0 XP, unranked, and the next threshold (100). `!top` skips members at 0 XP.

## Games

Anyone can play. There is no admin gate. `!games` prints the catalog in groups: instant (`!dice`, `!rps`, `!coinflip`, `!8ball`), size (`!grow` / `!dick`, `!dtop`, `!size`, `!dod`, `!pvp` / `!fight`, `!loan` / `!borrow`), board (`!minesweeper`), word/solo (`!wordle`, `!anagram`, `!scramble`, `!guess`, `!higherlower`, `!wouldyourather`, `!truthordare`), multiplayer (`!tictactoe`, `!connect4`, `!duel`, `!hangman`, `!story`), XP/casino (`!slots`, `!blackjack` / `!bj`, `!poker`, `!roulette`, `!crash`, `!trivia`), and social (`!ship`). Every command in that catalog is playable. `!hit` draws on an open blackjack hand. `!stand` holds an open blackjack or poker hand, and asks which one when both are open. `/games` works the same way. A minesweeper board expires after 15 minutes without a move. The word and solo rounds stay in memory for this process and drop after 30 minutes of quiet.

While a round is open, a move does not need the full bang. Trivia comes first: `a`, `A`, `!a`, `!A`, `!trivia c`, and glued `!triviac` are answers, and so is a short phrase such as `I think it's A` or `go with b`. A bare letter is read directly. A short line that is clearly an answer but not one of those forms can use the chat LLM, and only then. Other messages in the chat are not sent to the model for this. The same idea covers the first-run trivia difficulty prompt (`3`, `!hard`, `go with expert`), an open would-you-rather vote (`a` / `b`), a higher-or-lower call (`higher`, `h`), a bare `hit` or `stand` on your open hand, and a tic-tac-toe, connect-four, duel, or hangman turn when it is your move (`5`, `attack`, `e`). Trivia wins when a letter could be either. The difficulty read is deterministic. `!games` repeats the short version of this.

### Daily size

`!grow` (alias `!dick`) changes your size in this chat once per UTC day. The change is never 0 cm. Half the time it is a gain from 1 to 10 cm. Otherwise it is a loss from 1 to 5 cm. For the first 7 whole days after you start, every roll is a gain. A streak adds centimeters on days 2, 4, 8, 16, and 32 (and stays at +5 after that). The same bonus softens a loss. Miss a day and the streak starts over. The best streak is kept. A negative size also gets 1% of the depth, rounded, added to that day's change.

`!dtop` lists up to 10 sizes in this chat, longest first. `[+]` has not grown today. `[~]` has not grown for more than 7 days. A size of 0 that is also inactive is hidden. This is not the XP board. `!top`, `!leaderboard`, `!rank`, `!xp`, and `!level` are unchanged.

`!size` is your length, rank, streak, and fight record. Names are `@handle` or a display name. A numeric user id is never printed.

`!dod` picks one person who grew in the last 7 days, uniformly, and adds 1 to 5 cm. Once per chat per UTC day. It does not spend that person's daily grow.

`!pvp 5` (alias `!fight`) posts one open challenge for the chat. You need at least that many centimeters. Someone else accepts with `!pvp accept`, or by replying to the challenge with `!pvp`. You cannot take your own fight. The acceptor needs a size of at least 0. The winner is a coin flip and takes the bet. Win rate, win streak, and centimeters won or lost are kept. `!duel` and `!hit` are the other games and are not this fight.

`!loan` (alias `!borrow`) is only for a negative size. `!loan yes` sets it to 0. You then owe that many centimeters. Each later positive grow, and each fight you win, pays 10% of that gain until the debt is gone.

`DISABLE_CMD_GROW`, `DISABLE_CMD_TOP` (`!dtop`), `DISABLE_CMD_STATS` (`!size`), `DISABLE_CMD_DOD`, `DISABLE_CMD_PVP`, and `DISABLE_CMD_LOAN` turn that command off when the variable is set to any value. `DISABLE_STREAK` turns the streak bonus off. Ranges and the ratios above can be changed with `GROWTH_MIN`, `GROWTH_MAX`, `GROW_SHRINK_RATIO`, `NEWCOMERS_GRACE_DAYS`, `GROWTH_DOD_BONUS_MAX`, `TOP_LIMIT`, `INACTIVITY_DAYS`, `HELP_PUSSIES_COEF`, `LOAN_PAYOUT_COEF`, and `STREAK_BONUS_GRADES`. State is in SQLite, per chat. There is no inactive-size shrink job.

`!dice` rolls **1d6** and replies `🎲 @handle rolled a 4` (or `an 8`). The name is `@username` when a handle is known, otherwise the display name. Encrypted Chat events often carry only a numeric sender id, so the bot looks that id up (`GET /2/users/:id`) before choosing the name, the same lookup leave announcements use. With neither a handle nor a display name, the reply says `someone` and never prints the raw user id. Optional notation: `!dice 2d20`, `!dice d20` (count defaults to 1), `!dice 2` (sides default to 6), and `!dice 1d6+2`. A roll is capped at 20 dice, 100 sides, and a modifier of 1000. Anything else gets a one-line usage reply. `/dice` works the same way.

`!rps rock` (also `paper`, `scissors`, and `r` / `p` / `s` / `stone` / `scissor`) plays the bot, which throws at random. The reply names both throws and who won (`@handle wins`, `I win`, or `Tie`). A missing or unknown throw gets a one-line usage reply. `/rps` works the same way.

`!coinflip` flips heads or tails and names the player. `!coinflip heads` (or `tails`, `head`, `tail`, `h`, `t`) calls it; a matching flip wins. Anything else is a one-line usage reply. `!flip` and `/coinflip` are the same command.

`!8ball will it rain?` draws one classic answer: positive, neutral, negative, or snarky. The question is required and is not repeated in the reply. `!8ball` with no question returns a short usage line. `!eightball` and `/8ball` are the same command.

`!minesweeper` starts an easy 5×5 board (4 mines) in that chat, or reprints the current board if one is still going. `!minesweeper medium` (also `7` or `7x7`) starts a 7×7 board with 8 mines and replaces whatever was there. `!minesweeper r B3` (`reveal` and `open` too) opens a cell. The first open is never a mine, and a zero opens its neighbors. `!minesweeper f B3` (`flag`) toggles a flag; `unflag` clears one. Clearing every safe cell wins. Opening a mine loses and shows the field. The board stays in memory for that conversation and expires after 15 minutes without a move. `/minesweeper` is the same command.

`!wordle` deals one 5-letter word for the chat. The first open round of a UTC day is the daily word (the same word if the round expired and someone starts it again that day). `!wordle crane` guesses. Feedback is text, not color alone: `C=correct R=present A=absent`. Six guesses. After a win or a full board, `!wordle` with no guess starts a practice word. A guess has to be in the word list.

`!anagram` scrambles a word of 7 letters or more. `!anagram <word>` answers. The score starts at 10 per letter and drops 5 on each miss, with 5 tries. `!scramble` is a different list of 4-letter words and a different score: one try, then the next word. A solve adds letter count times the streak. A miss shows the word, resets the streak, and keeps the round score.

`!guess` picks a range (1–10, 1–20, 1–50, or 1–100) and a secret inside it. `!guess 20` is higher or lower until the number is found or the tries run out. `!higherlower` shows a card. `!higherlower higher` or `lower` (also `h` / `l`) draws the next card. The same rank is a push. A wrong call ends the streak.

`!wouldyourather` posts two options. `!wouldyourather A` or `B` votes once per person in that chat, and a second vote replaces the first. The reply shows the tally with `@handle`, a display name, or `someone`. `!wouldyourather next` deals another pair. `!truthordare` (or `truth` / `dare`) returns a fixed PG-13 prompt. Anything in the command about minors is refused, and the bot will not build a custom dare.

These replies use the same name lookup as `!dice`: `@handle`, a display name, or `someone`. A numeric user id is never printed. Win and lose lines for minesweeper use that same name.

`!tictactoe` challenges someone to a 3×3 board. Reply to their message with `!tictactoe`, or name them: `!tictactoe @handle`. A bare `!tictactoe` with nobody to challenge prints one line of usage. They accept with `!tictactoe accept` (the challenger is X and goes first) or play a square `1`–`9` (`a1`, `b2`, `c3` too) to accept and move first. Turns alternate. Three in a row wins, a full board draws, and `!tictactoe resign` forfeits. `!tictactoe status` reprints the board. `/tictactoe` is the same command.

`!connect4` uses that same challenge. The board is 7 columns by 6 rows. A move is a column `1`–`7` (the piece falls). Four in a row wins. A full board draws. `!connect4 resign` forfeits.

`!duel` uses that same challenge. Both start at 10 HP. On your turn, `!duel attack` rolls 1d6 damage, or `!duel defend` rolls 1d6 and blocks that much of the next hit. The challenged player can attack or defend to accept and take that action. At 0 HP the other player wins.

`!hangman start` plays alone against a word from a fixed list (6 lives). `!hangman @handle`, or a reply with no other arguments, challenges someone. Guesses alternate, lives are shared, and the player who solves it wins. Guess with `!hangman e` or `!hangman apple`. `!hangman status` shows the lives and the masked word, not the answer.

`!story start` opens one story in that conversation. `!story <sentence>` adds a single sentence (140 characters). The same person cannot write two lines in a row. `!story status` shows the count and the last line. `!story stop` ends it and prints the story. A bare `!story` explains usage, or shows status when one is already going.

Names in these replies are `@handle`, a display name, or `someone`, using the same lookup as `!dice`. A numeric user id is never printed. State is in memory, keyed by conversation and game id, not SQLite. A pending challenge expires after 10 minutes, a game in progress after 30 minutes, and a story after 2 hours without a line.

### Casino games

`!slots`, `!blackjack`, `!poker`, `!roulette`, `!crash`, and `!trivia` are real commands. They do not fall through to the unknown-command joke. `/slots` and the other slash forms work the same way. `!bj` is blackjack. `!slot` is slots. `!quiz` is trivia. `!hit` and `!stand` act on the open hand (`!stand` asks which game if both blackjack and poker are open).

Bets are **1–100**. Leave the amount off and the bet is **10 fun chips**. Fun chips start at **100** for each player in a conversation, live only in this process, and refill to 100 after they hit 0. Say `xp` to wager XP instead: `!slots xp 10`, `!blackjack 10 xp`. That debit happens only when XP is on and the balance covers the whole bet, so a wallet cannot go negative. The reply shows the balance before the bet and after the payout. A win that crosses a level adds the usual level-up line. XP that is off refuses the XP bet and leaves fun chips available.

Open hands (`!blackjack`, `!poker`, `!crash`) are in-memory sessions keyed by conversation and player. A trivia question is one session for the conversation, so anyone in the chat can answer the question that was posted. Scores stay per player. The difficulty is a conversation setting in that same memory. The chat shares one question, so it shares one tier. Sessions are swept when they expire or when the map is past its cap. A blackjack, poker, or crash bet that expires is lost. Trivia has no bet. The saved tier stays until the process restarts.

`!slots` spins three reels (cherry, lemon, orange, grape, diamond, seven). A pair returns the bet. Three of a kind pays 4×, grapes 5×, diamonds 8×, sevens 10×.

`!blackjack` deals two cards against the dealer. `!blackjack hit` draws. `!blackjack stand` holds. The dealer stands on every 17, including soft 17. A player who reaches 21 stands automatically. A natural pays 3:2 rounded down; any other win pays even money; a tie returns the bet. There is no double, split, or insurance. A hand expires after 10 minutes.

`!poker` is 5-card draw against the bot. You get five cards, then the bot gets five. `!poker draw 1 3` replaces up to 3 cards, once, and shows down immediately. `!poker stand` shows down without a draw. The bot does not draw. The better 5-card hand wins even money. Same rank is a push. A hand expires after 10 minutes.

`!roulette red` (also `black`, `r`, `b`, a number `0–36`, or `green` / `0`) spins a European wheel. Color pays 1:1. A single number, including 0, pays 35:1. `!roulette red 10` is the stake. There is no even/odd or dozen bet.

`!crash` hides a crash point and starts at 1.00×. The shown multiplier climbs with time (`e^(seconds/8)`, capped at 100×). `!crash out` wins when that multiplier is still below the crash point; landing on it or after it loses. Winnings are the bet times the multiplier, rounded down to an integer. `!crash auto 2.5` picks the cash-out in one message (1.01× through 100×, at most two decimals). A round expires after 10 minutes.

`!trivia` asks one multiple-choice question for the whole chat. The tier belongs to the conversation. The six tiers are Easy (everyday facts), Medium (school knowledge), Hard (solid general knowledge), Expert (a well-read adult), Master (specialist facts), and Insane (precise constants, dates, and niche results). Each tier has its own questions.

The first `!trivia` in that chat asks which tier before it deals a question. Reply `1`–`6`, a name (`easy`, `medium`, `hard`, `expert`, `master`, `insane`, or `med`), or `!trivia easy`. While that prompt is waiting, a bare `3`, `!hard`, or `go with expert` counts too. That read is deterministic. `!trivia` again reprints the prompt until someone picks. After that, `!trivia` deals at the saved tier. `!trivia` while a question is open still reprints it. `!trivia difficulty` (also `level`) asks again. `!trivia hard`, or another name, switches the tier. If a question is open, the switch applies to the next one. While a question is open, `1`–`4` answer it, so set Easy through Expert by name. `5` and `6` are Master and Insane, since those digits are not choices.

Anyone can answer with `!trivia a` (or `b`, `c`, `d`, or `1`–`4`), or, while it is open, with `a`, `!a`, `!triviac`, or a short phrase. The player who answers gets the point. `!trivia score` prints that player's score and up to eight labeled rows for the conversation. Questions expire after 2 minutes. Scores and the saved tier stay in memory until the process restarts.

`!ship @0xMatt66 @miladybot669` pairs two people who are in this chat. `!ship Matt Milady` does the same when those display names, or a unique first name or other substring, match one member each. A leading `@` and letter case are ignored. One name ships you with that person. The percent is stable for the pair. Names that match more than one member are asked again. Someone who has not been seen in this conversation is not shipped.

## Kitten and cheese photos

`!cheese` posts a small handful of photos: some kittens and some cheese, each as its own image. It does not make one combined kitten-with-cheese picture. Extra words after the command are ignored and are not used as a search prompt. Text that includes a banned age term is refused and does not search.

Search uses fixed queries only. DuckDuckGo runs first with safesearch on. If that fails or returns nothing, keyless Bing image HTML runs next, then a few SFW subreddits (`kittens`, `cats`, `cheese`). Each hit is posted as its own image. If upload fails, the bot posts that image's URL instead. The reply tags the person who sent the command (`@handle` when that account has one) and, in encrypted Chat, is a reply to that command message.

`!cheese` does not open https://grok.com/imagine, does not `POST` `https://api.x.ai/v1/images/generations`, and does not use `XAI_API_KEY`. It stays available when `!boobs` is off.

## Meow

`!meow` posts one random cute kitten photo as an image attachment. `!meow 5` posts those five photos in one message. The count is one positive integer with no leading zero. The maximum is 100. A larger number is clamped to 100, and the bot replies `Capped at 100.` before the pictures. Zero, a negative number, a fraction, or any other text gets `Usage: !meow [n]. n is how many pictures, from 1 to 100.` and posts nothing. Text that includes a banned age term is refused and does not fetch a photo. The reply tags the person who sent the command (`@handle` when that account has one) and, in encrypted Chat, is a reply to that command message. That label is the only text on the message. There is no page link.

Encrypted X Chat puts every photo on that one send. Each photo is uploaded on its own (`encryptStream`, then `POST /2/chat/media/upload`), and `encryptMessage` lists the `media_hash_key` values in one `attachments` array. chat-xdk and the Chat send API do not publish a smaller cap, so a count up to 100 is one message. Attachment filenames are numbered (`image-1.jpg`, `image-2.jpg`) because clients cache decrypted files by name. If X returns 400 `Message is too large`, the bot splits that send in half until it fits. Classic group DMs allow one media attachment per message: X's integrate guide says "Only one attachment per message is supported." A count in a classic group DM is one photo per message. A 429 or 402 on upload or send stops the rest.

Each photo tries Cataas first: `GET https://cataas.com/cat/kitten?json=true`. No API key. The JSON has to be a still (`image/jpeg`, `image/png`, or `image/webp`) whose tags include both `kitten` and `cute`. A gif, a meme tag (`photoshop`, `xbox`, `meme`, and the same kind of label), or any other host is skipped. One more draw is tried. A burst keeps distinct Cataas ids. This is not Grok Imagine and it does not use `XAI_API_KEY`.

If Cataas is down, repeats an id, or neither draw is a cute kitten still, the bot picks from `config/kitten-bank.txt`. That file is Wikimedia Commons kitten photos, checked on 2026-10-19. The process reads it at startup. A bad line fails startup. A burst uses distinct photos while Cataas and the bank have enough. If the count is larger than the photos on hand, later pictures may repeat, but not back-to-back when more than one photo is available. The photos that downloaded share as few messages as the conversation allows. If the first URL for that photo will not download or upload, the other source is tried once, in the same slot. A photo that still fails is skipped. A 429 or 402 stops the rest. If every photo fails, the bot says so in a short reply to the requester. It does not post the image URL.

`!meow` does not open https://grok.com/imagine, does not `POST` `https://api.x.ai/v1/images/generations`, and does not use `XAI_API_KEY`. It stays available when `!boobs` is off.

## Milady memes

`!milady` posts one random still from the Milady meme bank as an image attachment. `!milady 5` posts those five stills in one message. The count is one positive integer with no leading zero. The maximum is 100. A larger number is clamped to 100, and the bot replies `Capped at 100.` before the pictures. Zero, a negative number, a fraction, or any other text gets `Usage: !milady [n]. n is how many pictures, from 1 to 100.` and posts nothing. Text that includes a banned age term is refused and does not pick from the bank.

Any other group message that contains `milady` as a substring, in any case (`Milady`, `MILADY`, `miladys`), posts the same thing as bare `!milady`: one still, through that same handler. The check is a regular expression in this process. It does not call a model and it does not use LLM tokens. The reply tags the sender (`@handle` when that account has one) and, in encrypted Chat, is a reply to that message. Classic group DMs have no reply field, so the `@handle` is the tag. A message that is already `!milady` or `/milady` (any case, including a count or extra words) stays on the command path and is not posted twice. The bot's own messages never trigger it. A soft-muted member who is not an admin does not trigger it; that message is still deleted the same way as any other muted message. Admins keep the same mute exception as other replies. Each chat waits `MILADY_AUTO_COOLDOWN_SEC` seconds (default 60) before another automatic post. `0` disables that wait. The wait does not apply to an explicit `!milady`. `MILADY_AUTO_ENABLED=false` turns the automatic post off and leaves the command working. The message that contained the word stays in the chat. Only a `!milady` command is removed on the command timer.

Encrypted X Chat puts every still on that one send, same as `!meow`: one upload per image, then one `encryptMessage` whose `attachments` array holds up to 100. A 400 `Message is too large` splits that send in half until it fits. Classic group DMs allow one media attachment per message ("Only one attachment per message is supported"), so a count there is one still per message. A 429 or 402 stops the rest.

The bank is `config/milady-bank.txt`, scraped from https://memedepot.com/d/milady on 2026-10-07. It has 399 IMAGE and COPYPASTA stills. Videos were omitted because their `/public` URLs 404. A burst uses distinct stills while the bank has enough left. If the count is larger than the bank, later pictures may repeat, but not back-to-back when more than one still is loaded. The reply tags the person who sent the command (`@handle` when that account has one) and, in encrypted Chat, is a reply to that command message. That label is the only text on the message. There is no page link.

The process reads that file at startup. Optional `MILADY_EXTRA_URLS` adds more `https://memedepot.com/cdn-cgi/imagedelivery/.../public` URLs (commas, spaces, or newlines). x.ai and grok.com are not image hosts for this command. This is not a random OpenSea NFT.

The stills that downloaded share as few messages as the conversation allows. If the bank is empty, the bot says so and posts no pictures. A still that will not download or upload is skipped. A 429 or 402 stops the rest. If every still in the burst fails, the bot says so in a short reply to the requester. It does not post the image URL.

`!milady` does not open https://grok.com/imagine, does not `POST` `https://api.x.ai/v1/images/generations`, and does not use `XAI_API_KEY`. It does not call OpenSea. It stays available when `!boobs` is off.

## Yeag mirror

A group message that contains `yeag` as its own word, in any case (`YEAG`, `Yeag`, `yEaG`), gets the plain text `yeag` back in that chat. `yeager` does not match. The check is a word-boundary regular expression in this process. It does not call a model and it does not use LLM tokens.

The bot's own messages never mirror, so the posted `yeag` does not trigger another one. A soft-muted member who is not an admin does not trigger it. Admins keep the same mute exception as other replies. Each chat waits `YEAG_MIRROR_COOLDOWN_SEC` seconds (default 10) before another mirror. `0` disables that wait. `YEAG_MIRROR_ENABLED=false` turns yeag mirror off. One message is mirrored at most once.

## Fathom Lines

`!fathom` posts one random Fathom Lines NFT as an image attachment. The collection is hardcoded: contract `0xce62f2a3F0aB5B5f0f5c71313CDE70d96E14DE23`, OpenSea slug `fathom-lines`. Extra words are ignored and are not trait filters. Text that includes a banned age term is refused and does not call OpenSea. The reply tags the person who sent the command (`@handle` when that account has one) and, in encrypted Chat, is a reply to that command message. That label is the only text. There is no OpenSea link, collection URL, or token description.

The image comes from OpenSea, not from image generation. No `OPENSEA_API_KEY` is required.

The default call is `POST https://gql.opensea.io/graphql`. The query is `itemsByQuery` with `collectionSlug` `fathom-lines` and `query` `Fathom Lines <id>`, where `<id>` is a random token id from 1 to 4444. The bot keeps the hit whose `tokenId` matches that id and whose contract is `0xce62f2a3F0aB5B5f0f5c71313CDE70d96E14DE23`, then downloads `imageUrl`. That file is SVG. The bot rasterizes it to PNG before upload, because Chat and classic DM image uploads accept PNG and not SVG. A missing token is tried again, a few times.

Set `OPENSEA_API_KEY` to use the REST NFT endpoint instead: `GET https://api.opensea.io/api/v2/chain/ethereum/contract/0xce62f2a3F0aB5B5f0f5c71313CDE70d96E14DE23/nfts/<id>` with header `x-api-key`. The image is `display_image_url`, or `image_url` when that is the one OpenSea returned. An SVG from that endpoint is rasterized the same way. The key is not logged.

If the public GraphQL call is rate-limited and `OPENSEA_API_KEY` is unset, the bot requests a free key with `POST https://api.opensea.io/api/v2/auth/keys`, caches it until `expires_at`, and uses the REST call above. You do not need to put a key in the environment for that.

The bytes are uploaded as the only attachment. If OpenSea is down, rate-limits the bot, returns no image URL, or the download, raster, or upload fails, the bot says so in a short reply to the requester. It does not post the image URL or an OpenSea page.

`!fathom` does not open https://grok.com/imagine, does not `POST` `https://api.x.ai/v1/images/generations`, and does not use `XAI_API_KEY`. It stays available when `!boobs` is off.

## Adult photos

`!boobs` posts a chest or cleavage photo. `!ass` posts a butt-from-behind photo. `!booty` and `!booties` are retired: they are not commands, they do not post, and they do not become an unknown-command joke. `!boobs` and `!ass` are **off** unless you opt in. The post tags the person who sent the command (`@handle` when that account has one) and, in encrypted Chat, is a reply to that command message. There is no other caption and no `18+` label. Extra text is refused and is not used as a prompt or a search query.

```bash
BOOBS_ENABLED=true
```

`BOOBS_ENABLED` overrides `boobs.enabled`. `BOOBS_ENABLED=false` forces them off even when the YAML says true. That flag does not gate `!imagine`. Rate limits default to unlimited (`0`). A positive per-user or per-conversation count is enforced only together with a positive `rate_limit_window_ms`. Those timestamps live in `boobs_rate` and are shared by `!boobs` and `!ass`. The table is left in place. They do not apply to `!imagine`. Image URLs are not logged (only the host).

**Adult commands do not call Imagine.** `!boobs` and `!ass` never open https://grok.com/imagine and never `POST` `https://api.x.ai/v1/images/generations`. `BOOBS_IMAGE_PROVIDER` is still parsed (`imagine`, aliases `grok` and `grok-imagine`, or `search`) so an existing `.env` does not fail startup, and it does not turn generation back on. A signed-out Chrome session and a content-moderation reply belong to `!imagine` and `!video`, not to these commands.

`IMAGINE_BACKEND` still chooses the backend for `!imagine` and `!video` only. `browser` (the default) uses the shared Chrome profile. `api` keeps the console client, which `POST`s `https://api.x.ai/v1/images/generations` with `Authorization: Bearer`, `n: 1`, and `response_format: "url"`. The key is `XAI_API_KEY`. If that is unset, the grok LLM stack is used: `LLM_PROVIDER` is `grok` or `xai`, or `LLM_BASE_URL` / `OPENAI_BASE_URL` contains `api.x.ai`, and then `LLM_API_KEY`, else `OPENAI_API_KEY`. Browser mode does not use that key for images or video. `!voice` still does. Adult commands do not use either backend.

`BOOBS_IMAGINE_MODEL` defaults to `grok-imagine-image-quality`. Any `grok-imagine-image…` id is accepted, including `grok-imagine-image` and `grok-imagine-image-2.0`. A bad id fails startup. `BOOBS_IMAGINE_ASPECT_RATIO` is optional. Omit it and the model chooses. Accepted values: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `2:1`, `1:2`, `19.5:9`, `9:19.5`, `20:9`, `9:20`, `21:9`, `5:2`, `auto`. A bad ratio fails startup. These variables are env-only. They are not in `config/default.yaml`. They apply to `!imagine` when `IMAGINE_BACKEND=api`. Adult commands do not send a prompt.

The last 8 posted image URLs and byte hashes in a conversation are skipped, for the saved bank and for search. That memory is in-process, per conversation, shared with `!imagine`, and is not written to SQLite or the log. A restart clears it.

Saved-bank files skip the search text filter and the vision check. Search hits still use both.

**Imagine public CDN (the adult photo source when the flag is on).** `BOOBS_IMAGINE_APP` defaults to off. The flag does not open grok.com and does not log in. It only `GET`s JPEG and mp4 URLs you already pasted. When it is `true`, an adult command tries that saved bank first:

| Variable | Command |
| --- | --- |
| `BOOBS_IMAGINE_PUBLIC_URL` | `!boobs` (one JPEG) |
| `BOOBS_IMAGINE_PUBLIC_BOOTY_URL` | `!ass` (one JPEG) |
| `BOOBS_IMAGINE_PUBLIC_BOOTY_URLS` | `!ass` still bank |
| `BOOBS_IMAGINE_PUBLIC_ASS_VIDEO_URLS` | `!ass` clips |
| `BOOBS_IMAGINE_PUBLIC_BOOTY_VIDEO_URLS` | Parsed only. No command plays these clips |
| `BOOBS_IMAGINE_PUBLIC_BOOBS_VIDEO_URLS` | `!boobs` clips |

Each still must be `https://imagine-public.x.ai/imagine-public/images/<uuid>.jpg` (or `.jpeg`) with no query string and no signature. A bad value fails startup. The still bank is comma- or whitespace-separated; newlines count, including inside quotes, and a line that starts with `#` is skipped. The single booty URL is still valid on its own. When both booty still variables are set, that URL is added to the bank and a repeated canonical URL is kept once. `!ass` uses that still bank. `!boobs` stays on the single chest URL.

`!boobs` and `!ass` each build one pool from that command's stills plus that command's videos and pick uniformly at random. `BOOBS_IMAGINE_PUBLIC_BOOTY_VIDEO_URLS` is still parsed so a bad entry fails startup, and neither command plays it. Each entry is an https mp4: `imagine-public.x.ai` with no query, or any other https host whose path ends in `.mp4` (a query string is allowed, the same shape `!video` downloads). Lists use the same comma, whitespace, newline, and `#` comment rules. A bad entry fails startup.

A JPEG is uploaded on the existing photo path (classic `dm_image`, or Chat `encryptStream` plus `POST /2/chat/media/upload`). An mp4 is downloaded with the same helper as `!video` and posted with Chat `sendVideo` (`media_type` 3). Classic group DMs cannot attach mp4, so a video draw is skipped and another pool item is tried. A failed download or upload does the same and does not post the mp4 URL as text. The only text on the post is the requester's `@handle` (or display name). Encrypted Chat sends that with `encryptReply`, so the photo or clip is threaded under the command, and the handle is a mention entity. Classic group DMs have no reply field, so the same `@handle` is the message text next to the attachment. There is no `18+` label. The pool is the first step for these commands. It does not wait on Imagine, and a grok.com moderation or signed-out session does not apply here. A URL or byte hash already in that conversation's last 8 posts is skipped and another item is tried. A download that is not a JPEG, or not an mp4, is skipped the same way. If the pool for that command is empty, or every candidate is skipped, the command continues to search. Startup logs that the saved bank is in use. It does not print chest or booty counts. `!imagine` and `!video` ignore the flag and these variables.

`config/booty-bank.example.txt` is a copy-paste list. The process does not load it. On deploy set:

```bash
BOOBS_IMAGINE_APP=true
BOOBS_IMAGINE_PUBLIC_BOOTY_URLS="<paste config/booty-bank.example.txt>"
```

Those CDN addresses show up on grok.com/imagine after you sign in and pass the age gate. Copy the image address into the env vars above. The bank stays a static HTTPS GET. `!imagine` and `!video` are separate: the browser worker in [Imagine](#imagine) opens that page with the shared Chrome profile. Adult commands do not.

**Search cascade.** Used when the saved bank is off, empty, or every candidate was skipped. Adult commands do not call Imagine, so this path does not post a content-moderation reply and does not stop for a signed-out browser session. Those replies still belong to `!imagine` and `!video`. Default search provider is DuckDuckGo. No API key. It loads a `vqd` token from `https://duckduckgo.com/?q=…`, then `https://duckduckgo.com/i.js` with safesearch off (`p=-1`). The query is the fixed phrase for that command (no `18+`). If DuckDuckGo fails, returns no direct image URLs, or returns nothing that passes the text filter, the bot tries keyless Bing HTML (`https://www.bing.com/images/async`, `adlt=off`), then Reddit. Bing HTML does not use the Azure Image Search API or `BOOBS_SEARCH_API_KEY`. Set `BOOBS_SEARCH_PROVIDER=reddit` to skip DuckDuckGo and Bing HTML. After the filter, URLs and downloaded byte hashes from the last 8 posts in that conversation are dropped.

Reddit reads `gateway.reddit.com` listings (`sort=hot`, `allow_over18=1`) for that command's fixed subreddits and keeps posts marked NSFW / `over_18` with a direct `i.redd.it`, `preview.redd.it`, or `i.imgur.com` image. The subreddit name stays with the hit so a short title from that board still counts as on-topic. Public `www.reddit.com/r/<sub>/hot.json` is only a fallback. That JSON is often HTTP 403 from cloud IPs.

On the search path, titles, snippets, and URLs that mention minors, teen, lolita, schoolgirl, or similar are dropped. Each hit must name the command's body part. Genital wording and obvious junk are dropped. If nothing on-topic is left, the bot says to try again.

| `BOOBS_SEARCH_PROVIDER` | Key | Request |
| --- | --- | --- |
| `duckduckgo` (default search; aliases `ddg`, `ddgs`) | none | DuckDuckGo `i.js`, then keyless Bing HTML, then Reddit |
| `reddit` | none | `gateway.reddit.com`, then `hot.json` |
| `serpapi` | `BOOBS_SEARCH_API_KEY` | SerpAPI Google Images, `safe=off` |
| `bing` | `BOOBS_SEARCH_API_KEY` | Azure Bing Image Search, `safeSearch=Off` |

A missing key on `serpapi` or `bing` makes the command say so and does not call the API. DuckDuckGo, the Bing HTML fallback, and Reddit do not use that key.

**Vision** is off by default and applies only to search hits. `BOOBS_VISION=true` or `boobs.vision: true` (env wins) downloads a few candidates and asks the configured LLM whether the image matches the command and shows no genitalia. A reject, error, or timeout skips that image. If none pass, the user is asked to try again. With the flag off, no search image is sent to the model. Saved-bank bytes are not sent to that check.

| Conversation | Delivery |
| --- | --- |
| Classic group DM | Download (https, max 5 MB, jpeg/png/gif/webp) and upload with `POST /2/media/upload` (`media_category` `dm_image` or `dm_gif`). The message text is only `@handle`. Classic DMs have no reply field. Needs `media.write`. |
| Encrypted Chat (`g…`) | Inline photo or mp4. Bytes are `encryptStream`'d, uploaded via `POST /2/chat/media/upload`, then sent with `encryptReply` so the post threads under the command. The text is `@handle` with a mention entity. `media_type` is omitted for a photo and set to 3 for an mp4. |
| Search, if upload or download fails and a URL exists | The text is `@handle` plus the image URL. In encrypted Chat that message replies to the command. A saved-bank upload that fails tries the next bank item and does not post the CDN URL as text. |

## Imagine

`!imagine a neon cat in a cyberpunk alley` generates one image from that prompt and posts it in the same group. `/imagine` works the same way. The prompt is trimmed and sent as written. It does not use the search cascade, and it stays available when `!boobs` is off. It is not under the adult rate limit.

**Browser is the default** (`IMAGINE_BACKEND=browser`, also `gui` / `web`). The bot opens https://grok.com/imagine in Chrome, chooses Image, submits the prompt, and posts the image bytes. It does not call `https://api.x.ai/v1/images/generations` or `/v1/videos`. `IMAGINE_USE_BROWSER=false` selects the API only when `IMAGINE_BACKEND` is unset. When both are set, `IMAGINE_BACKEND` wins. A bad value fails startup.

The worker has to run on the machine where Matt's `@0xMatt66` Chrome session is available. This process does not type the password or pass the age gate for you.

1. Make a dedicated profile directory, for example `~/.config/x-combot/chrome-grok`. Do not point this at a Chrome profile that is already open. Chrome locks that directory.
2. Sign in once, then quit Chrome:

```bash
google-chrome --user-data-dir=$HOME/.config/x-combot/chrome-grok https://grok.com/imagine
```

3. Set `IMAGINE_CHROME_PROFILE` to that directory. The default launch is a visible window (`IMAGINE_BROWSER_HEADLESS=true` hides it). `IMAGINE_BROWSER_CHANNEL` defaults to `chrome`.

To leave Chrome open, start it with a debugging port and attach:

```bash
google-chrome --remote-debugging-port=9222 --user-data-dir=$HOME/.config/x-combot/chrome-grok
```

`IMAGINE_BROWSER_CDP_URL=http://127.0.0.1:9222` wins over `IMAGINE_CHROME_PROFILE`. The bot opens a tab in that Chrome and does not close the browser on shutdown.

If the profile is missing, locked, or not signed in, the chat says so. Browser mode does not fall back to the API. Images wait up to 3 minutes and videos up to 10 unless `IMAGINE_BROWSER_TIMEOUT_MS` is set (a whole number of milliseconds, at least 1000). One generation runs at a time so the shared profile is not opened twice.

Smoke check, same worker the bot uses:

```bash
npm run imagine:browser -- --mode image --prompt "a red cube on a white table"
```

That writes one file under the temp directory and prints the path. It still needs the Chrome session above.

`IMAGINE_BACKEND=api` keeps the old client for an emergency. It needs `XAI_API_KEY` (or the grok LLM key stack). With no key the bot says image generation needs `XAI_API_KEY`. The client uses `BOOBS_IMAGINE_MODEL` and `BOOBS_IMAGINE_ASPECT_RATIO`. The temporary URL is downloaded and uploaded as an inline photo. Adult commands do not use this client.

In either backend the image's only text is the requester's `@handle`, and in encrypted Chat the post replies to the command. If an upload fails and a file URL exists, the bot posts `@handle` plus the URL, still as a reply in encrypted Chat. A bytes-only result with no file URL cannot fall back to a link. If Imagine blocks the image for content moderation, the bot says so in the same chat and suggests five softer prompts (from the chat model when LLM replies are enabled, otherwise a local rewrite). Other generation failures say to try again. `!imagine` does not fall back to web search. `!boobs` and `!ass` do not call Imagine, so they do not use that moderation reply and a signed-out browser session does not block their saved bank or search.

A blank `!imagine` replies with a one-line example. Prompts are trimmed and sent as written; this bot does not cap their length. If generation rejects a prompt for length, the bot says it is too long. Prompts that mention minors are refused and are not sent. A result whose URL or byte hash matches one of the last 8 images in that conversation is generated once more; a second repeat fails the command.

## Video

`!video a paper boat drifting down a rain-soaked street` starts a Grok Imagine video in the same group. `/video` works the same way. The bot replies immediately that generation has started, because a clip often takes a few minutes, and it keeps handling other messages while that runs. A restart does not resume a clip that was still generating. The prompt is trimmed and sent as written. It does not use image search, the adult-command switch, or the adult rate limit, and it stays available when `!boobs` is off.

Browser mode uses the same Chrome session as `!imagine`. The worker opens https://grok.com/imagine, chooses Video, and waits for an mp4. It does not `POST` `https://api.x.ai/v1/videos/generations` and it does not poll `GET /v1/videos/{request_id}`. A missing or signed-out session gets the same chat line as `!imagine` and does not call the API.

`IMAGINE_BACKEND=api` needs the same xAI key as API Imagine (`XAI_API_KEY`, or the grok LLM key stack). With no key the bot says video generation needs `XAI_API_KEY`. That client `POST`s `https://api.x.ai/v1/videos/generations` and polls `GET https://api.x.ai/v1/videos/{request_id}` every few seconds (3s, then up to 5s) until `done`, `failed`, or `expired`, or about 10 minutes pass.

`VIDEO_IMAGINE_MODEL` defaults to `grok-imagine-video-1.5`. `VIDEO_IMAGINE_DURATION` defaults to 5 seconds (1–15). `VIDEO_IMAGINE_ASPECT_RATIO` defaults to `16:9` (`9:16`, `1:1`, `4:3`, `3:4`, `3:2`, `2:3` also work). `VIDEO_IMAGINE_RESOLUTION` defaults to `720p` (`480p` or `1080p`). A bad value fails startup. These are env-only and apply to the API backend. Browser mode clicks a matching duration or aspect control when the page shows one, and otherwise uses whatever the Imagine page already has selected.

When the clip is ready, encrypted Chat uploads the mp4 the same way as a photo (`encryptStream`, `POST /2/chat/media/upload`) with `media_type` 3 so it plays inline. The clip and the "started" line both tag the requester and reply to the command. Browser mode already has those bytes, so it does not download them again. API mode downloads the temporary mp4 first. If that upload fails and a temporary file URL exists, the bot posts `@handle` plus the URL, still as a reply in encrypted Chat, and says the link will expire. A classic group DM cannot attach an mp4 (those uploads are image and gif only), so it posts that URL when one exists. With bytes and no file URL, it says to try again in encrypted Chat. If Imagine blocks the video, the bot says so and suggests five softer prompts, the same helper `!imagine` uses. Other failures and timeouts get a short line. The bot does not cap prompt length. If generation rejects one for length, the chat says so. Prompts that mention minors are refused and are not sent.

## Turning Imagine off

`!imagine` and `!video` stay on until someone turns them off on the machine that runs the bot. This is not a chat command, and it does not use the adult-photo switch. `!boobs` and `!ass` keep working. `!help` still lists both commands. When one is off, that line gains `(off)`, or `(off until 2026-10-19 10:00 ET)` when an expiry is still in the future. `!games` is the game catalog and does not include these two; the switch does not change that list.

The state file is `data/imagine-toggle.json` (mode `0600`), next to the database. `data/` is gitignored. A custom `DATABASE_PATH` puts the file in that directory instead of `data/`. The bot stats the file when someone uses `!imagine`, `!video`, `!help`, or `!status`, and rereads it when the mtime changes, so a toggle applies without a restart. A missing or invalid file means both stay on.

```json
{"image":false,"video":false,"until":"2026-10-19T10:00:00-04:00","updatedAt":"2026-10-12T14:06:00.000Z"}
```

`until` is optional. When that instant has passed, both commands are on again and the process logs that once. `on` clears `until`. A later `off` without `--for` or `--until` clears it too, so the off switch stays off until the next `on`.

Run these on the bot machine:

```bash
npm run imagine -- status
npm run imagine -- on
npm run imagine -- off
npm run imagine -- on image
npm run imagine -- on video
npm run imagine -- on all
npm run imagine -- off image
npm run imagine -- off video
npm run imagine -- off all
npm run imagine -- off --for 7d
npm run imagine -- off image --for 7d
npm run imagine -- off --until 2026-10-19T10:00:00-04:00
```

`status` prints image, video, and the expiry in America/New_York. The target defaults to `all`. `off --for 7d` sets `until` to now plus 7 days (`30m`, `12h`, and `2w` work too). `--until` accepts an ISO time with a zone, or a New York wall time (`2026-10-19` or `2026-10-19 10:00`). The write is a temp file in the same directory, mode `0600`, then a rename.

While a channel is off, that command replies with one line and does not open Chrome or call an API:

- `Image generation is turned off for now.`
- `Video generation is turned off for now.`

## Voice

`!voice` with no persona shows a short menu and does not speak. `/voice` works the same way. Pick one, then a line: `!voice girl1 hello there` or `!voice 10 hello there`. A number from 1 to 10 selects the same voice as `girl1` through `girl10`. A line with no persona, or an unknown first token, shows the menu again. The bot does not choose a voice for unstructured text.

1. Girl 1 — `!voice girl1 <text>`
2. Girl 2 — `!voice girl2 <text>`
3. Girl 3 — `!voice girl3 <text>`
4. Girl 4 — `!voice girl4 <text>`
5. Girl 5 — `!voice girl5 <text>`
6. Girl 6 — `!voice girl6 <text>`
7. Girl 7 — `!voice girl7 <text>`
8. Girl 8 — `!voice girl8 <text>`
9. Girl 9 — `!voice girl9 <text>`
10. Girl 10 — `!voice girl10 <text>`

The bot waits for the clip and posts it in one reply that tags the requester and, in encrypted Chat, replies to the command. The audio caption is only that `@handle`. Synthesis is usually a few seconds, so there is no separate "Speaking…" line. It uses an xAI key (`XAI_API_KEY`, or the grok LLM key stack). With no key the bot says voice needs `XAI_API_KEY`. Browser Imagine does not move `!voice` off that API. It does not use image search or the `!boobs` switch, and it stays available when `!boobs` is off.

The client `POST`s `https://api.x.ai/v1/tts` with `{ "text", "voice_id", "language" }`. `language` is required. The response is raw MP3 bytes. `with_timestamps` is not set. `VOICE_TTS_LANGUAGE` defaults to `en` (a BCP-47 tag such as `pt-BR`, or `auto`). A bad value fails startup. The line is trimmed and sent as written. The bot does not cap its length. Lines that mention minors are refused and are not sent to the API. If synthesis rejects the text for length or moderation, the bot says so in a short line. The spoken text is not written to the log.

Encrypted Chat uploads the mp3 the same way as a photo (`encryptStream`, `POST /2/chat/media/upload`). The attachment sets `media_type` 4, which chat-xdk documents as audio (`1` image, `2` gif, `3` video, `4` audio). `duration_millis` is estimated from the default 128 kbps MP3. Width and height are `1` because the attachment descriptor requires them and audio has no frame. The encrypted text is empty. If that upload fails, the bot says to try again. There is no temporary URL from this API. Classic group DMs only upload images and GIFs, so `!voice` there says encrypted Chat is required and does not call the API. A response larger than 8 MB is rejected with a short line.

## Troll mode

`!troll @handle` adds that person to the troll list for this conversation. It does not clear anyone already on the list. `/troll` works the same way. The bot also accepts a display name it can already match (a participant's name, or the same @mention lookup as `!warn`) and a reply with no handle, the same way a bare `!warn` can target the replied-to sender. Saying `!troll @handle` again does not remove them, and `!troll off` does not either. `!untroll @handle` removes that person and leaves everyone else enabled. A reply with no handle works for `!untroll` the same way. Bare `!troll` (no person and no reply) says whether troll-all is on and lists who is named in this chat. Bare `!untroll` lists the named people and does not remove anyone or turn troll-all off. `!untroll all` clears every named target and turns troll-all off for this conversation. `!untroll clear` does the same thing. The word is case-insensitive, and `/untroll all` works too. The reply says the named list is empty and troll-all is off. If both are already clear, the reply says so. Other conversations keep their lists and their flag. `!untroll @all` and a longer name such as `!untroll allison` still name a person. After every successful add or remove of one person, the reply includes the full named list for that chat. An empty named list says so.

`!troll all` turns on troll-all for this conversation. `/troll all` works the same way, and the word is case-insensitive. The mode is one row per conversation (`troll_all`), not a copy of whoever is in the chat right now, so a person who talks later is covered without running the command again. Anyone who is not the bot gets the same roast as a named target. Each person has their own 45-second cooldown, including people who are only covered by troll-all, so one busy chat is not a flood. Named targets keep their own cooldown row. The bot's own messages are never roasted. The `!troll` and `!untroll` command lines do not roast the person who sent them. The reply says `Troll all: on` and then the named list, or that the named list is empty. Saying `!troll all` again leaves the flag on and repeats that status. `!troll @all` and a longer name such as `!troll allison` still name a person. `!untroll @handle` while troll-all is on only removes that name from the list. The flag still covers them until `!untroll all`.

A line that is clearly for the bot is not roasted, for a named target or for troll-all. A direct reply to a bot message is one case. The parent has to be the bot the same way other replies are trusted: `replyToSenderId`, or a verified reply preview. A line aimed at the bot is the other case, using the same wake as `!ask`: it starts with `@botname` or a configured prefix such as `@bot` or `!ask`, or the message @mentions the bot. An answer while `!request` is still asking questions is not roasted, including when that answer is ordinary text and not a reply or an @mention. A normal chat line that is neither a reply to the bot nor aimed at the bot still is. Skipping one of those lines does not use up that person's 45-second cooldown.

While someone is on the list, each eligible message from that person in this chat gets a reply in the same chat. Several people can be on the list at once, and each of them is roasted on their own. The reply addresses them as `@handle`, their display name, or "someone". It never prints a numeric API user id. Replies alternate a canned "your mom" burn with a short roast from the same LLM path as `!ask` (1–3 sentences). The roast uses what they just said, their recent lines in this chat, and up to five public posts. Mom jokes and roasts stay in adult roast territory: no sexual content about anyone under 18. A message that trips the existing age filter is not quoted; the bot posts a mom joke instead.

The named list is one row per person per conversation in SQLite (`troll_targets`), so it survives a restart. Troll-all is a separate flag (`troll_all`). A database that still has the old single-target row is migrated on open, and that person stays enabled with the same cooldown and roast turn. Activity and the catch-up poll can deliver the same Chat message twice; the existing replay dedupe runs before a troll reply, so a replay does not roast again. Each named person, and each person covered only by troll-all, is trolled at most once every 45 seconds. Roasting one person does not pause the others. A skipped reply is silent, and that person stays covered through the pause.

**Timeline permission.** Posts come from `GET /2/users/:id/tweets` with the user token. That endpoint is covered by the scopes `npm run oauth` already requests: `tweet.read` and `users.read`. No extra scope. Some X app access tiers do not include user timelines. A 403 or other failure is logged and the roast continues from the chat lines, or from a mom joke when the LLM is off or the completion fails. A successful read is cached in this process for two minutes and shared with `!ask`, `!roast`, and `!linkroast`, so a second roast in that window does not read the timeline again.

## Roast

`!roast @handle` posts one roast and stops. `/roast` works the same way. It does not turn on `!troll`, and `!untroll` does not apply. The target is resolved the same way as `!troll` and `!warn`: an `@handle`, a display name already on the message, or a reply with no name.

The roast uses that person's recent lines in this conversation (the same history fetch `!troll` uses, one page, up to six kept lines) and up to five public posts from `GET /2/users/:id/tweets` (`tweet.read` and `users.read`, the same call and two-minute cache as troll mode). A timeline failure is logged and the roast continues from the chat lines. Fewer than two kept lines is thin history: the roast says there is not much from them in this chat and uses whatever lines and posts it has. Lines that trip the age filter are dropped. The model reply is 1–3 sentences, adult roast tone, no minors, and no numeric API user ids. The reply tags the person who sent `!roast` and, in encrypted Chat, replies to that command. The body also names the target. With no LLM, or if the completion fails, the bot posts a mom joke instead.

## Cartoon bits

`!darwin`, `!lastwords`, `!obituary`, and `!finalboss` each post one canned line. `/darwin` and the other `/` forms are the same commands. Extra words on `!darwin`, `!lastwords`, and `!finalboss` are ignored. They do not call the LLM, do not read a timeline, do not spend XP, and do not grant XP.

The lines are fiction: cartoon physics, a fake last line, a roast obituary, or a video-game boss vignette. They do not describe real-world methods of suicide or self-harm. There is no how-to. Each bank is checked before it is posted. A line that fails that check is skipped. If none of the lines are usable, the bot posts a safe canned fallback instead. Nothing in these commands is an instruction.

`!darwin` names the person who sent it (`@handle`, display name, or "someone") and tells one absurd way a cartoon version of them went out: anvils, pies, painted tunnels, rubber chickens, level geometry. Not a real method.

`!lastwords` is one original dramatic or dumb last line. It does not quote a famous line verbatim.

`!obituary` is one short roast paragraph in the same mean-funny tone as the other roast commands. An `@handle`, a numeric id, or a display name already on the message picks that person. With no name, a reply targets the replied-to sender, unless that sender is the bot. Otherwise it names the requester. With nobody to name, the line says "this chat". Naming the bot gets `Pick someone else.` A name that does not resolve gets `Could not resolve that user.`

`!finalboss` is one ridiculous vignette of a video-game boss going down. It names the requester the same way `!darwin` does. The defeat is a pie, a whoopee cushion, a health bar, or a loot drop. It is not a real fight and not a real method.

The reply tags the requester and, in encrypted Chat, is a reply to the command. These bangs delete after 15 minutes with the other public commands. The line stays.

## Link roast

`!linkroast on` turns link roast on for this conversation. `/linkroast` works the same way. `!linkroast off` turns it off. The command and `on` / `off` are case-insensitive. Each toggle gets a short acknowledgement. Saying `on` again, or `off` when it is already off, does not change the flag.

While it is on, a message that contains any link gets a reply in the same chat. A link is an `http` or `https` URL, or a `www.` URL that normalizes to one. Full X and Twitter status URLs still count, including `https://x.com/user/status/123`, `https://twitter.com/i/web/status/123`, and `https://www.x.com/user/status/123`. So do `t.co` and other shortlinks, other X links (a profile, a search page, `help.x.com`), and any other host (YouTube, OpenSea, a news site). A bare domain with no scheme and no `www.` does not count (`example.com/story`). An email address does not count.

A `!` or `/` command line is not roasted. `!ask https://example.com/...` and `!rules` stay commands. The roast is for an unsolicited link, not for a bang that happens to include one.

A shared X post counts when the payload names it, even if the text has no URL. That is the chat "Sent a post" card: the push line is `Name: Sent a post`, the message text is empty, and the client draws the tweet preview itself. chat-xdk decrypts that as a text message with a post attachment. The post lives in two places, and either one is enough: `content.attachments` is `{ post: { restId, postUrl } }`, and the event's `attachments` list is `{ attachmentType: "post", restId, postUrl }`. `restId` alone counts. The preview is hydrated on the receiving client, so the ciphertext often has no `http` URL at all. A `url` card (`attachmentType: "url"`) counts the same way. A url entity that carries its own URL is included too. Classic `GET /2/dm_events` puts the same idea on `entities.urls` (`url`, `expanded_url`, `display_url`) and `referenced_tweets[].id`. A photo, video, GIF, or other media attachment is not a link. Activity only delivers the encrypted event, so the words "Sent a post" are not in the payload. A native share that arrives with no URL, no post id, and no url or post card is not visible to the bot, so that message stays quiet.

Link roast skips links replied to the bot or aimed at the bot. A reply to a bot message is skipped, including a "Sent a post" share whose parent is the bot. The parent has to be the bot the same way other replies are trusted: `replyToSenderId`, or a verified reply preview. A message aimed at the bot is skipped too, using the same wake as `!ask`: it starts with the bot's @handle or a prefix such as `@bot` or `!ask`, or the message @mentions the bot. A link that is neither a reply to the bot nor aimed at the bot is still roasted. Cooldown and on/off stay as they are.

The reply is one or two short sentences, about 200 characters, cut on a sentence boundary when the model runs long. It is a vulgar adult-chat roast: swearing and crude insults are fine. It does not target a protected class, use a slur, threaten anyone, or encourage self-harm. It does not mention minors, print a numeric API user id or a URL, or end with XP, points, or any score suffix. It does not open on a fixed lead-in. The old first line came from the prompt, which told the model to roast an "unsolicited promo" and to lead with the label, and from six canned replies that all started the same way (`{label} pasted/dropped a link`). That lead-in is gone. The prompt bans those openers, sends a different angle and opener style on each call, and is shown the last 20 openers from this chat so it does not reuse them. Those openers live in memory and reset on restart. The usual @mention reply tag still names the sender. The roast text does not repeat that name as its first words.

The roast uses the same LLM completion path as `!troll` (Grok when that provider is configured), with a higher temperature and a low max token count. If the LLM is off or the completion fails, the bot posts a random short line from a pool of canned roasts, also with no XP and no shared opener. When a status URL names an account (`https://x.com/name/status/123`), or a shared post's URL does, that account's recent public posts are added to the prompt if the timeline read succeeds. The same two-minute cache as `!troll` is used. `https://x.com/i/web/status/123` has no account name, so it does not trigger a lookup. A timeline failure is logged and the roast continues from the chat line. The flag is one row per conversation in SQLite (`linkroast`), so it survives a restart. Each person is roasted at most once every 45 seconds in that conversation (`linkroast_cooldown`). Several links in one message still produce one roast. If that message already got a troll reply, link roast stays quiet. A skipped reply is silent, and the mode stays on through that pause. The bot ignores its own messages. A replay of the same Chat message does not roast again, because the existing dedupe runs first.

## Status

`!status` is owner-only, the same gate as `!auth`: only `BOT_OWNER_ID` gets a reply. `ADMIN_IDS` and per-group admins are ignored, and so is everyone else. The bot stays quiet and does not post the snapshot. `/status` is the same command. The name is case-insensitive, and extra words are ignored. When the owner sends it, the reply is in the same chat and tags them.

The snapshot is whatever this process already knows. It does not call X, the LLM, or Imagine to build the reply. It names the bot handle when one is known, how long this process has been up, and whether the Chat poller and Activity push are ok, still starting, off, or degraded. The keys line is the one to read when bangs go quiet: `BACKOFF` means `GET /2/users/…/public_keys` returned 429 or 402 and signing-key loads are waiting that window out. Cached user and signing-key counts stay on that line so you can see what decrypt already holds. A clear cache says `Keys: ok`. That line also shows the last successful public_keys fetch and how many fetches have succeeded or failed since this process started. The time survives a restart because it is restored from the cache; the counts do not. LLM is the configured provider and model, or `off`. Imagine is `browser` when `IMAGINE_BACKEND` is browser (the default: grok.com/imagine in the signed-in Chrome session) or `api` when it is `api`, with `video` when that API client is on. `api off` means the API backend is selected but no xAI key is configured. The same line says whether image and video generation are on or off, and a New York time when an operator expiry is still in the future (`back 2026-10-19 10:00 ET`). That part is reread from `data/imagine-toggle.json` when `!status` runs. This chat's welcome flag, troll list, and linkroast flag are included. Saved-bank sizes are not included. The package version and a short git sha are added when the files can be read. Tokens, API keys, and environment dumps are not included.

## Feature requests

`!request <idea>` (alias `!featurerequest`, and the `/` forms) lets anyone in an authorized chat ask for a feature. The bot does not implement it in this process. Chief of Staff and cloud agents do that after review.

Bare `!request` asks what they want. With an idea, the bot uses the same LLM client as `!ask` (no group history) to ask a few short questions about the goal, a constraint, or an example, and nudges toward an MVP. It stops after three questions. `just build it`, `MVP is fine`, or about ten minutes of silence files whatever is already known. Those clarifying calls share the per-user LLM rate limit; over the limit, it files without another question. If the model is off or the call fails, it still files from the text it has. After the MVP is chosen, and before the pending file, optional webhook, or owner DM, the same model writes a safety review. That review still runs when the ask budget is already spent. If it cannot, `safety.risk` is `unknown`.

The in-chat confirmation is a short summary. It tags the requester and, in encrypted Chat, threads under their message, the same way other command replies do.

Chief of Staff is notified by a file, not by a webhook secret Matt has to copy. On finalize the bot writes one JSON file to `data/feature-requests/pending/<uuid>.json`. That folder sits next to the SQLite file, so a custom `DATABASE_PATH` moves it with the database. Directories are created when the first request is filed. Chief of Staff polls `data/feature-requests/pending/*.json` on the shared live box. The file is renamed into place, so a poll does not read a half-written body. The bot does not implement the idea.

`REQUEST_WEBHOOK_URL` is optional. When it is set, the same JSON is also POSTed. When `REQUEST_WEBHOOK_SECRET` is set, the header is `Authorization: Bearer <secret>`. No other secret header is sent. Redirects are not followed, so the URL should be the final endpoint. The secret is not logged and is not written into the JSON file. Unset, the request still files. If the POST fails, the pending file remains and the bot DMs `BOT_OWNER_ID` when that send works.

The file and the POST use the same body:

| Field | |
| --- | --- |
| `type` | `feature_request` |
| `summary`, `detail`, `mvp_scope` | What will be filed. `summary` is the in-chat line |
| `requester` | `id`, plus `username` and `displayName` when known |
| `conversationId` | The chat it was asked in |
| `clarification` | Q&A transcript (`user` / `bot` turns) |
| `complexity_hint` | LLM guess: `simple`, `medium`, or `large`. Chief of Staff decides for real |
| `safety` | LLM review run after the MVP is chosen and before the file is written. `risk` is `benign`, `suspicious`, `malicious`, or `unknown`. `reasons` is a short list of why. `categories` may include `auth_bypass`, `secrets`, `exfil`, `spam`, `billing_abuse`, `harassment`, `prompt_injection`, `illegal`. Chief of Staff re-checks and prompts Matt before auto-merge when risk is not clearly benign. If the model cannot review, `risk` is `unknown` and the request is still filed |
| `timestamp` | ISO time |

A copy of the same JSON is also stored in SQLite `feature_requests`. Chief of Staff polls the pending folder, not that table. An unfinished Q&A is kept in memory; a restart drops it, and the requester can send `!request` again. Filed files and SQLite rows stay.

When that idea is built and deployed, Chief of Staff drops a file so this process tags the requester in the same chat. See [Ready notifications](#ready-notifications).

## Ready notifications

After a `!request` feature is deployed, Chief of Staff tells the requester in the group chat where they asked. This process does that from a file drop. There is no public command and no `!notify`.

The folder sits next to the SQLite file, the same way feature requests do. Default `DATABASE_PATH` (`data/bot.sqlite`) means:

| Directory | Who writes it | What it means |
| --- | --- | --- |
| `data/notifications/pending/` | Chief of Staff | One JSON file per person to tag |
| `data/notifications/processing/` | This process | Claimed, send in progress |
| `data/notifications/done/` | This process | Posted in that chat |
| `data/notifications/failed/` | This process | Not posted. `reason` says why |

The bot creates all four directories on its poll. If Chief of Staff drops a file first, create `pending/` (the parent `data/` directory already exists on the live box).

Write the body to `pending/.<id>.json.tmp`, then rename it to `pending/<id>.json`. The name is a safe token such as a UUID. The rename is the signal that the JSON is complete. Files that start with `.` or do not end in `.json` are left alone.

The poll runs every 5 seconds. Each tick renames a pending file into `processing/` before reading it, so two polls cannot send it twice. A successful mention to one group renames that file into `done/` and leaves the original JSON. A queue run, or a send to more than one group, is rewritten into `done/` with `results` and `completedAt` added. Anything that cannot be posted is rewritten into `failed/` with `reason` and `failedAt` added. A run or fan-out that posts nowhere also keeps `results`. The original fields stay, so copying that file back to `pending/` retries it (`reason`, `failedAt`, `results`, and `completedAt` are ignored on the way in). A file left in `processing/` by a crash is tried again on the next tick. If that send had already reached the chat, the retry posts the same line, or runs the command, again.

`userId` is resolved with `GET /2/users/:id` (`getUserById`). When that lookup returns no @handle, the file's optional `handle` is used, then the newest `sender_label` for that sender in `chat_history_messages` (`data/bot.sqlite`) that is an @handle. A display name does not count. If all three miss, the file moves to `failed/` with `reason` `No @handle for that userId.` A lookup that throws does not fall through. This order is the same for a mention post and a queue run.

The chat line is `@handle your !command is live` when `text` is omitted. When `text` is set, that string is the body and the handle is still prefixed, unless the body already starts with that `@handle`. The post goes through Chat `sendMessage`. The mention entity covers the `@handle` bytes only, the same range other outbound mentions use. The default line does not name another chat app. Do not put that name in `text`.

If the Chat identity is not open, the file is not sent. It moves to `failed/` with `reason` `Chat is unavailable.` A lookup or send that throws, a user with no @handle, or a file that is not the schema below also moves to `failed/` with its own `reason`.

A group that is not in `chat_authorizations` is not posted to and is not a place a command runs. One group in the file fails that file with `reason` `Conversation is not authorized.` In a list, that group is one failed `results` entry with the same reason. `!auth` in the chat is still the way a group gets onto that list. A queue file cannot authorize a group.

**Run a real command.** `"run": true` or `"mode": "run"` executes `command` through the same parser and handlers as a member typing it. `command` is the full line, such as `!milady` or `!milady 3`. The output is the handler's own post. For `!milady` that is the native memedepot image with the requester's `@handle` caption. `text` is not also posted. The engine is given a synthetic inbound message: the group id, the requester's user id and handle, and a unique message id that was never sent in Chat. That id is not written into chat history and is not auto-deleted. A real inbound message from the bot is still ignored. A queue file may set `userId` to the bot's own id; only that queue path skips the bot's own-message check.

Only an allowlist may be queue-run. Today that list is `!milady` (the `/milady` form is the same command). Owner and admin commands are not on it, including `!auth`, `!purge`, `!warn`, `!kick`, `!mute`, `!admin`, and `!set`. A file that names one fails with `reason` `!purge cannot be run from the notification queue.` (the bang in the reason is the one in the file). Adding a command means adding its name to `QUEUE_RUN_COMMANDS` in `src/bot/notifications.ts`. `!help` does not mention the queue.

**Several groups.** `conversationIds` is a list of encrypted group ids. `"conversationId": "all"` means every row in `chat_authorizations`, which is the set of groups the bot was authorized in and is still asked to post to. Do not set both. Each id is checked against `chat_authorizations`. A send or command that returns HTTP 404 or 410 is skipped: the bot is no longer in that group. The other groups still run. The done or failed file gets a `results` array, one object per group, with `status` `sent`, `failed`, or `skipped`, `messageIds` when a send returned them, and `reason` when it did not. A file is `done/` when at least one group was posted, and `failed/` when none were. A single `conversationId` that 404s fails the file with `Bot is not in that group (404).` Copying a failed file back to `pending/` runs it again, including a command that already posted.

Mention post Chief of Staff writes:

```json
{
  "conversationId": "g2029561975647150382",
  "userId": "1577700998226890753",
  "command": "!milady",
  "text": "your !milady is live — try !milady"
}
```

Run `!milady` in that group. `"mode": "run"` is the same switch as `"run": true`.

```json
{
  "conversationId": "g2029561975647150382",
  "userId": "1577700998226890753",
  "run": true,
  "command": "!milady"
}
```

```json
{
  "conversationId": "g2029561975647150382",
  "userId": "1577700998226890753",
  "mode": "run",
  "command": "!milady 3",
  "handle": "alice"
}
```

`handle` is optional. It is used only when `getUserById` returns no @handle, and it wins over `sender_label`.

Fan out to every authorized group the bot is still in, or to a list:

```json
{
  "conversationId": "all",
  "userId": "1577700998226890753",
  "run": true,
  "command": "!milady"
}
```

```json
{
  "conversationIds": ["g2029561975647150382", "g2029561975647150999"],
  "userId": "1577700998226890753",
  "run": true,
  "command": "!milady"
}
```

A finished run file in `done/` keeps the fields above and adds `results` and `completedAt`:

```json
{
  "conversationId": "all",
  "userId": "1577700998226890753",
  "run": true,
  "command": "!milady",
  "results": [
    { "conversationId": "g2029561975647150382", "status": "sent", "messageIds": ["123"] },
    { "conversationId": "g2029561975647150999", "status": "skipped", "reason": "Bot is not in that group (404)." }
  ],
  "completedAt": "2026-11-24T19:00:00.000Z"
}
```

| Field | Required | |
| --- | --- | --- |
| `conversationId` | one target | Encrypted Chat group id (`g` plus digits), or `"all"` for every `chat_authorizations` row. Not together with `conversationIds` |
| `conversationIds` | one target | Array of those group ids. Duplicates are dropped. Max 100 |
| `userId` | yes | Numeric X user id of the requester. The bot looks up the @handle |
| `handle` | no | `@handle` used when the lookup returns nothing, before `sender_label` |
| `command` | one of these, and required for a run | Mention mode: bang name such as `!milady`, used only when `text` is omitted. The posted line is `@handle your !milady is live`. Run mode: the line to execute, such as `!milady` or `!milady 3` |
| `text` | one of these | Mention mode only. Body after the @handle. When set, this is the line (the bot still prefixes `@handle`). Max 500 characters. Ignored when `run` is set |
| `run` | no | `true` executes `command`. Omit it to post the mention line |
| `mode` | no | `"run"` is the same as `"run": true`. Any other value fails the file |

`text` wins when both `text` and `command` are set and `run` is not. Other fields are ignored. In mention mode, `command` is a letter, then letters, digits, or underscores, with an optional leading `!`. The process logs each file to `logs/bot.log` with the mode, the conversation id, sent message ids, and the reason when a group is skipped or fails. Message text is not logged.

## Public timelines, web search, and workers

`!ask`, `@bot`, `!summarize`, and `!analyze` can use two tools: `lookup_user_timeline` and `web_search`. The same timeline cache feeds `!troll`, `!roast`, and `!linkroast`. This does not call api.x.ai image or video generation, and it does not open grok.com/imagine.

**Who gets a timeline.** Before the model answers, the bot loads recent public posts when the question needs them:

- An `@handle` in the question or on the message, including a handle that is not in the group.
- "Who is \<name\>" when that display name or username is already known in this chat.
- "Who is \<handle\>" for a single outside handle (`who is naval`).
- "Who is this?" (also "that" / "them") when the message is a reply. The replied-to account is the one that is read.

Up to three accounts are loaded up front. The model can call `lookup_user_timeline` for another `@handle`. Posts come from `GET /2/users/:id/tweets` with the user token (`tweet.read`, `users.read`), excluding retweets and replies, up to five posts. A numeric id is never put in the prompt or the reply.

**Cache and limits.** A successful read is reused for two minutes. A miss or a failure is reused for 30 seconds, or for the API's retry window on HTTP 429 or 402 (capped at 10 minutes). This process also stops at 20 timeline lookups a minute. Lookups for the same account that overlap share one request. A failure is logged. The model is given a short line: `Couldn't read that public timeline just now.` An unknown handle gets `No public X account matched that handle.` The chat reply still goes out from whatever context is left.

**Web search.** `web_search` is a keyless DuckDuckGo HTML lookup. Results are cached for two minutes. It does not use an X AI key. If the request fails, the tool result is `Web search is unavailable right now.`

**Workers.** A complex `!ask` can run more than one LLM call. Several questions on their own lines, or "who is A and who is B", each become a worker. At most five workers run at once. Further calls wait in this process. Each worker may call the two tools. The bot then posts one combined reply. These workers are functions in this bot. They are not other Grok bots or assistants. `!summarize` and `!analyze` stay one call, and they can still use the tools. One `!ask` still counts as one request against the per-user LLM rate limit.

## LLM replies

Independent of the X API tier. The bot calls OpenAI-compatible **Chat Completions** (`POST {base}/chat/completions`). `LLM_PROVIDER` wins over `llm.provider` in YAML. There is no per-conversation provider switch.

| `LLM_PROVIDER` | Aliases | Default base URL | Default model | API key |
| --- | --- | --- | --- | --- |
| `openai` (default) | | `https://api.openai.com/v1` | `gpt-4o-mini` | `OPENAI_API_KEY`, else `LLM_API_KEY` |
| `grok` | `xai` | `https://api.x.ai/v1` | `grok-4.6` | `XAI_API_KEY`, else `LLM_API_KEY`, else `OPENAI_API_KEY` |
| `local` | `ollama`, `openai-compatible` | `http://127.0.0.1:11434/v1` | `llama3.2` | optional (`LLM_API_KEY`) |
| | `lmstudio` | `http://127.0.0.1:1234/v1` | `llama3.2` | optional |

`LLM_MODEL` and `LLM_BASE_URL` override those defaults. `LLM_BASE_URL` wins over `OPENAI_BASE_URL`.

**Grok.** `Authorization: Bearer $XAI_API_KEY` against `https://api.x.ai/v1/chat/completions`. Create a key at [console.x.ai](https://console.x.ai). xAI also documents a Responses API; this bot stays on Chat Completions so every provider shares one client. Default model is `grok-4.6`. `LLM_PROVIDER=grok` or `openai` without a key exits at startup. Leaving the provider unset and omitting keys still starts the bot; `!ask` then explains how to configure it. Local providers do not require a cloud key. `127.0.0.1` only works when the bot process can open that port.

Unknown bang commands (`!banana`, `!diediesillygoat`) use a dedicated prompt. They do not load group history. The name is a word that contains a letter, so `!dice` and `!8ball` both count; a bare number or a hyphenated token does not. Registered names stay on their own path, including `!request`, `!featurerequest`, `!status`, `!admin`, `!imagine`, `!video`, `!voice`, `!cheese`, `!meow`, `!milady`, `!fathom`, `!troll`, `!untroll`, `!roast`, `!darwin`, `!lastwords`, `!obituary`, `!finalboss`, `!linkroast`, `!boobs`, `!rps`, `!coinflip`, `!flip`, `!8ball`, `!eightball`, `!minesweeper`, `!games`, `!wordle`, `!anagram`, `!scramble`, `!guess`, `!higherlower`, `!wouldyourather`, `!truthordare`, `!tictactoe`, `!connect4`, `!duel`, `!hangman`, `!story`, `!slots`, `!blackjack`, `!bj`, `!poker`, `!roulette`, `!crash`, `!trivia`, `!ship`, `!grow`, `!dick`, `!dtop`, `!size`, `!dod`, `!pvp`, `!fight`, `!loan`, `!borrow`, `!hit`, `!stand`, `!purge`, and `!warn` with no user. The joke shares the per-user LLM rate limit with `!ask`. When the model cannot be called, the bot stays quiet. A real `!ask` still explains those gates out loud.

| `llm.context_mode` | What is sent | Reads |
| --- | --- | --- |
| `none` | The question plus `none_recent_messages` (default 3) | Local tail when Chat history is on. Otherwise one X page if that window is > 0 |
| `recent` (default) | Last N. Encrypted groups use 100 unless the conversation set `llm_recent_messages`. Classic DMs and `CHAT_HISTORY_ENABLED=false` use `recent_messages` (default 20) | Local tail. X only when history is off |
| `full` / `conversation` | Up to `full_max_messages` / `full_max_chars` | Local tail when history is on. Otherwise up to `max_pages` (default 5) × 100 events |

Classic history is `GET /2/dm_conversations/:id/dm_events` (~30 days). `g…` groups keep a local copy and do not call `GET /2/chat/conversations/:id/events` to answer `!ask`, `@bot`, `!summarize`, or `!analyze`. See [Local Chat history](#local-chat-history). `!summarize` and `!analyze` still use the full window, truncated by those caps. Truncation drops oldest messages by default. The model prompt is not stored. The decrypted group transcript is, in SQLite. Rate-limit timestamps are.

A Chat 429, 402, or 503, or any error with `retryAfterMs`, while loading that history does not drop the ask. The bot waits once (at most 5 seconds) and reads history again. `!ask` and `@bot` then answer with empty chat context if the read is still blocked, same as `!troll` continuing when timeline or chat history fails. `!summarize` and `!analyze` need that history, and a reply that cannot be sent is the same kind of block: the bot tags the requester (`X Chat is rate-limiting me right now. I'll retry this and reply when it clears.`) and stores the ask in SQLite `llm_retry_jobs`. Poll ticks and a 15 second timer drain that table. The row survives a restart. After 48 failed drains, or 6 hours, the bot says to send it again. The ciphertext of the original message is not written into the row; a later reply still tags the sender and threads when a sequence id was saved.

A reply to one of this bot's messages is the same ask as `@botname …`. The parent is identified by `replyToSenderId` when Chat validates it, otherwise by the stored author (`message_authors`, then local Chat history). That covers messages this process sent and messages stored before a restart. A reply that starts with `!` or `/` stays on the command path. A reply that also `@`mentions the bot still answers once. Replies to other people, the bot's own lines, and chats with `llm_enabled` off do not take this path. `llm.reply_wake` is on by default; `!set llm_reply_wake off` turns it off for one conversation.

`llm.allow: admins` gates `!ask`, summarize, analyze, and unknown-bang jokes to the owner, `ADMIN_IDS`, and per-group admins. The system prompt is `llm.system_prompt` in `config/default.yaml`. It tells the model it cannot kick users on X.

Full history and summarize/analyze on a classic group DM are extra pay-per-use reads on top of the poll loop. Encrypted groups answer from the local store.

## Local Chat history

Encrypted group plaintext is kept in the same SQLite file as the rest of the bot (`DATABASE_PATH`, default `data/bot.sqlite`) after that group is authorized with `!auth`. `CHAT_HISTORY_ENABLED` defaults to on. Set it to `false` and `!ask` goes back to reading X on each question.

The file is chmod `0600` at startup, including `bot.sqlite-wal` and `bot.sqlite-shm` when those exist. `data/` is gitignored. Message text is not written to `logs/bot.log`. Backfill logs the conversation id, page count, rows stored, and whether that chat is done.

Tables: `chat_history_messages`, `chat_history_membership`, `chat_history_backfill`, plus alias and delete-tombstone rows. Indexes: `(conversation_id, ts_ms)`, `(conversation_id, sender_id)`, and a unique key on `(conversation_id, message_id)` and on `(conversation_id, sequence_id)` when a sequence id is present. The same message seen from Activity, the poller, and a restart is one row. Text search uses FTS5 when this SQLite build has it, and `LIKE` otherwise.

Each row stores the message id, sequence id, sender id, `@handle` or display name when we have one, timestamp, text, reply-to id, and a short media marker (`image`, `video`, `audio`, `gif`, `file`). Membership rows store join, add, and leave with who and when. The bot's own sends are included. So is every page the live poll and the wake catch-up already decrypted.

Pictures and other inline attachments (video, audio, gif, file) are also written to disk. `CHAT_MEDIA_BACKUP_ENABLED` defaults to on, and it does nothing when chat history is off. Files go in `data/chat-media/<conversation_id>/<YYYY-MM-DD>/<message_id>-<n>.<ext>` next to the database (`YYYY-MM-DD` is UTC). `<n>` starts at 1. Each file is mode `0600`, and the directory is mode `0700`. The path is stored in `chat_history_media`, linked to that message. A poll re-pull, a restart, or the bot's own send does not write the file twice. The bot's own pictures, video, and voice notes are copied from the bytes it just posted, so those do not wait on a download. Other people's files are downloaded with `GET /2/chat/media/{id}/{media_hash_key}` and decrypted with chat-xdk 0.8.1. A file on a v1 message (`contents_encryption_version`) is opened with `decryptFile` and the raw event. A file sealed under the conversation key still opens with `decryptFileWithKey`. The attachment is recorded as pending when the message is stored, before the download runs, so a restart during a rate-limit pause resumes it. A file that cannot be fetched, or one over the size cap, is marked failed and is not retried. An attachment with no download hash, such as a legacy media URL, still keeps the short marker on the message and is marked `no_hash`. That work is queued after the message is stored. It does not block or fail message handling. A 429 or 402 pauses the queue for the retry-after, and it also waits while a public_keys backoff is already open. Other failures retry with backoff, then log one warning. `CHAT_MEDIA_BACKUP_MAX_BYTES` is an optional plaintext cap; unset means no cap, and a larger file is skipped. This is not a chat command. `!help all` notes that older attachments are saved.

Messages saved before that backup existed only have the short marker. The hash was not stored, and the transcript walk does not visit those pages again, so the file was never downloaded. `CHAT_MEDIA_BACKFILL_ENABLED` defaults to on. On startup the log counts messages that have media and no file yet (`remaining`) plus file rows by status (`saved`, `pending`, `failed`, `no_hash`, `unavailable`). After each successful Chat poll, once the transcript walk has nothing left to fetch, the bot reads one older events page and saves photos, videos, GIFs, audio, and other attachments the same way as new ones. A 429 or 402 on that read uses the history backoff and resumes from the saved cursor. A download 429 or 402 pauses the queue, and the next page waits until that pause ends. A restart continues the cursor and any `pending` row. A file already on disk is not written twice. An attachment that still has no hash is marked `no_hash` and is not retried. A message that never appears on a fully decrypted events list is marked `unavailable` when the walk finishes. A page that did not fully decrypt stays on the cursor and is tried again, so those attachments are not marked unavailable on the first failure. After `CHAT_MEDIA_BACKFILL_DECRYPT_ATTEMPTS` undecrypted pages (default 5, stored on the backfill row), the remaining files are marked unavailable and that chat is not read again for this catch-up. A finished catch-up starts again when a new message has a media marker and no media row. `no_hash` and `unavailable` rows do not start another walk. A download X rejects (including 404) stays `failed`. Each page logs `Chat media backfill` with the conversation, pages, queued, no_hash, unavailable, remaining, and done. `false` turns the catch-up off. New attachments are still saved. It does not run on the message path.

Nothing is pruned unless an operator sets a cap. `CHAT_HISTORY_MAX_MESSAGES` and `CHAT_HISTORY_MAX_DAYS` default to unset, which is `0` and means unlimited. A positive value is an opt-in limit, applied at startup and once an hour. `0` on either variable leaves that dimension uncapped. The LLM tail is a `LIMIT` query, not a full-table load.

`!purge` does not remove or rewrite that text. Rows X actually deleted get `deleted_in_x_at` and `deleted_by='purge'`. Mute-delete stamps `deleted_by='mute'`. The 15-minute command cleanup stamps `deleted_by='cleanup'`. A delete X itself delivers stamps `deleted_by='x'`. None of those paths run `DELETE` on `chat_history_messages` or `chat_message_index`. The logged transcript stays complete after the message is gone from X. They still count for `!ask` and local search. `CHAT_HISTORY_INCLUDE_DELETED` defaults to true. Set it to `false` and those rows are left out of the prompt and out of search. The text stays on disk either way.

Edits from X replace `text` and keep the previous body in `original_text`. Deletes from X set `deleted_in_x_at` and `deleted_by='x'` and leave the text. chat-xdk 0.8.1 exposes an edit as decrypted `contentType` `edit` (`updatedText` and `targetMessageSequenceId`). Older events use `messageEdit` / `message_edit` and `updated_text`. A user delete is a separate event. 0.8.1 surfaces it as `type` `messageDeleted` with `sequenceIds`. This bot also records `messageDelete` / `message_delete` when an older decrypt emits one and names target sequence or message ids. There is no captured live fixture of that event in this repo. If X never delivers user deletes on the Activity or events-list payloads this process decrypts, those deletes are not learned here. `!purge` still stamps the rows this account deleted.

Backfill walks `GET /2/chat/conversations/:id/events` once per chat, from the newest page back to the start, and saves the cursor and a done flag. It runs for every group already known at startup and for a group the first time it is seen. It fetches at most one page per poll tick, and only after that tick's normal reads and any wake catch-up have succeeded. It does not run while a history 429/402 backoff is active. The first 429 or 402 stops the walk, arms that backoff, and the next tick resumes from the saved cursor. A finished transcript walk is never walked again. Command handling does not wait on it. Attachment catch-up is a separate cursor (`chat_media_backfill`) and still runs after that walk is idle. If the local store is empty, `!ask` answers with what is stored (possibly nothing) and does not call X for context.

Questions are also searched locally (keyword, `@sender`, and today / yesterday / last week / last month). Matching lines are added to the prompt, including membership lines such as who was added. There is no separate search command. Operators on the bot machine export the transcript with `npm run history:export`. That script is not a chat command. See [Export local chat history](#export-local-chat-history).

## Environment

`.env.example` is the checklist. Env wins over YAML where both exist.

| Variable | Role |
| --- | --- |
| `CLIENT_ID`, `CLIENT_SECRET` | OAuth client. The secret also signs Activity webhook CRC and POSTs |
| `REDIRECT_URI` | Callback. Default `http://127.0.0.1:3000/callback` |
| `ACCESS_TOKEN`, `REFRESH_TOKEN` | Optional paste. Prefer `data/tokens.json` from `npm run oauth` |
| `BOT_OWNER_ID` | Required. Human owner. Always an admin |
| `BOT_USER_ID` | Optional. Must match the token when set |
| `ADMIN_IDS` | Comma-separated numeric ids. Admins in every conversation |
| `CHAT_LISTEN` | `all`, `allowlist`, or `off`. Unset follows the table in [Which groups](#which-groups) |
| `CHAT_CONVERSATION_IDS` | Allowlist of `g…` ids. Empty plus a Chat identity means every encrypted group |
| `CHAT_CONVERSATION_DENY_IDS` | Groups to skip |
| `CHAT_KEYS_PATH` | Default `data/chat-keys.json` |
| `CHAT_REMOTE_KEYS_PATH` | Member public_keys cache. Default `data/chat-remote-keys.json` (beside the identity file). Restarts reuse it. Not the bot identity |
| `CHAT_PUBLIC_KEYS_SUMMARY_MINUTES` | How often to log one public_keys fetch summary. Default 60. Whole minutes from 1 to 10080. A quiet window is not logged. See [Member public-key cache](#member-public-key-cache) |
| `CHAT_RECENT_MESSAGES_PATH` | Recent message ids for `!purge`. Default `data/chat-recent-messages.json`. No message text. Restarts reuse it |
| `CHAT_PIN` | One-time Juicebox PIN. Needs `juicebox-sdk`. Not needed after the key file matches a registered public key |
| `CHAT_POLL_INTERVAL_MS` | Chat catch-up interval, start-to-start, when Activity is on and the private menu has no saved welcome check. Overrides the Activity 5-minute default. A saved menu value (30 seconds to 15 minutes) wins over this variable |
| `CHAT_POLL_CONCURRENCY` | Groups read at once inside one Chat poll tick. Default 4. Whole number from 1 to 8. Ticks do not overlap |
| `CHAT_POLL_IDLE_MAX_MS` | Cap for quiet Chat polls when Activity is off. Default 120000 |
| `CHAT_WAKE_COMMAND_MAX_AGE_MINUTES` | Wake catch-up answers commands newer than this. Default 30. Older commands are marked handled and not answered. Whole minutes, 0 or more |
| `CHAT_WAKE_MAX_GROUPS` | How many groups the wake reads, most recently active first. Default 1. Whole number >= 1. The others stay on the normal poll rotation |
| `DM_POLL` | `true` keeps classic `GET /2/dm_events` on while Chat is active. `false` always skips it |
| `POLL_INTERVAL_MS` | Shared poll interval. YAML default 12000 |
| `ACTIVITY_ENABLED` | `true` starts Activity. YAML default off |
| `ACTIVITY_TRANSPORT` | `stream` (default), `webhook`, or `both` |
| `ACTIVITY_SUBSCRIBE` | Create `chat.received` when missing. Default true |
| `ACTIVITY_BEARER_TOKEN` | App-only bearer for list, stream, and `POST /2/webhooks` |
| `ACTIVITY_WEBHOOK_PORT`, `ACTIVITY_WEBHOOK_PATH`, `ACTIVITY_WEBHOOK_URL` | Local listener and the public HTTPS URL |
| `ACTIVITY_WEBHOOK_HOST` | Bind address. Default `127.0.0.1` |
| `ACTIVITY_STREAM_BYTE_STALE_MS` | Reconnect when the Activity socket receives no bytes, keepalive included, for this long. Default 60000. `0` disables |
| `ACTIVITY_STREAM_RECYCLE_MS` | Proactive HTTP/2 session recycle. Default 1800000. `0` disables |
| `ACTIVITY_STREAM_MISS_GRACE_MS` | Polled messages younger than this are not treated as a missed stream. Default 15000 |
| `ACTIVITY_STREAM_HEALTH_LOG_MS` | Health line interval (event, keepalive, poll, poll interval, event-loop p99 and max). Default 180000. `0` disables |
| `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL`, `LLM_API_KEY` | Provider selection. See [LLM replies](#llm-replies) |
| `REQUEST_WEBHOOK_URL` | Optional second notify. `!request` also POSTs the same JSON here. Unset still writes `data/feature-requests/pending/`. See [Feature requests](#feature-requests) |
| `REQUEST_WEBHOOK_SECRET` | Optional. When the URL is set, sent as `Authorization: Bearer <secret>`. Not logged |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | OpenAI, and the last-resort key for Grok |
| `XAI_API_KEY` | Preferred Grok key. TTS, LLM, and Imagine only when `IMAGINE_BACKEND=api` |
| `IMAGINE_BACKEND` | `browser` (default) or `api`. Browser does not call image or video generation routes |
| `IMAGINE_USE_BROWSER` | `false` selects `api` when `IMAGINE_BACKEND` is unset. `IMAGINE_BACKEND` wins |
| `IMAGINE_CHROME_PROFILE` | Chrome user-data dir signed in as @0xMatt66 at grok.com/imagine |
| `IMAGINE_BROWSER_CDP_URL` | Attach to a running Chrome, for example `http://127.0.0.1:9222`. Wins over the profile |
| `IMAGINE_BROWSER_HEADLESS` | Unset shows a window. `true` hides it |
| `IMAGINE_BROWSER_CHANNEL` | Playwright channel. Default `chrome` |
| `IMAGINE_BROWSER_TIMEOUT_MS` | Wait override for image and video, milliseconds, at least 1000 |
| `XP_ENABLED` | Overrides `xp.enabled` |
| `BOOBS_ENABLED`, `BOOBS_VISION` | Adult commands, and the vision check on search hits only |
| `BOOBS_IMAGE_PROVIDER` | Still parsed (`imagine` or `search`). Adult commands ignore it and use the saved bank, then search. It does not open grok.com/imagine |
| `BOOBS_IMAGINE_MODEL` | Default `grok-imagine-image-quality`. Used by `!imagine` when `IMAGINE_BACKEND=api`. Adult commands do not send it |
| `BOOBS_IMAGINE_ASPECT_RATIO` | Optional. Omit it and the model chooses. Used by `!imagine` in API mode. Adult commands do not send it |
| `BOOBS_IMAGINE_APP` | Default off. When on, adult commands fetch the saved public-CDN bank before search. Does not drive grok.com |
| `BOOBS_IMAGINE_PUBLIC_URL` | `!boobs` JPEG on `imagine-public.x.ai`. Used only when the app flag is on |
| `BOOBS_IMAGINE_PUBLIC_BOOTY_URL` | One `!ass` JPEG on the same host. Used only when the app flag is on |
| `BOOBS_IMAGINE_PUBLIC_BOOTY_URLS` | Bank of those JPEGs, comma- or whitespace-separated. Merged with the single URL. Two or more rotate at random |
| `BOOBS_IMAGINE_PUBLIC_ASS_VIDEO_URLS` | `!ass` mp4 bank. Mixed with the `!ass` stills. Used only when the app flag is on |
| `BOOBS_IMAGINE_PUBLIC_BOOTY_VIDEO_URLS` | Parsed only. No command plays these clips |
| `BOOBS_IMAGINE_PUBLIC_BOOBS_VIDEO_URLS` | `!boobs` mp4 bank. Mixed with the chest JPEG |
| `VIDEO_IMAGINE_MODEL` | Default `grok-imagine-video-1.5` for `!video` |
| `VIDEO_IMAGINE_DURATION` | Seconds, 1–15. Default 5 |
| `VIDEO_IMAGINE_ASPECT_RATIO` | Default `16:9` |
| `VIDEO_IMAGINE_RESOLUTION` | Default `720p`. Also `480p` or `1080p` |
| `VOICE_TTS_LANGUAGE` | Default `en` for `!voice`. A BCP-47 tag or `auto`. Personas choose the voice |
| `BOOBS_SEARCH_PROVIDER`, `BOOBS_SEARCH_API_KEY` | Search fallback. The key is only for `serpapi` and Azure `bing` |
| `CONFIG_PATH` | Default `config/default.yaml` |
| `DATABASE_PATH` | Default `data/bot.sqlite` |
| `CHAT_HISTORY_ENABLED` | Default true. Plaintext history for encrypted groups. `false` makes `!ask` read X again |
| `CHAT_HISTORY_MAX_MESSAGES` | Optional. Unset or `0` keeps every message. A positive number is a per-conversation cap, pruned at startup and hourly |
| `CHAT_HISTORY_MAX_DAYS` | Optional. Unset or `0` keeps every day. A positive number drops older rows at startup and hourly |
| `CHAT_HISTORY_INCLUDE_DELETED` | Default true. `false` leaves deleted-in-X rows out of the LLM prompt and local search. The text stays in SQLite |
| `CHAT_MEDIA_BACKUP_ENABLED` | Default true. Save decrypted Chat attachments under `data/chat-media`. `false` turns that off. Does nothing when chat history is off. Not a chat command |
| `CHAT_MEDIA_BACKUP_MAX_BYTES` | Optional. Unset means no size cap. A positive byte count skips larger plaintext files |
| `CHAT_MEDIA_BACKFILL_ENABLED` | Default true. Save attachments from messages stored before backup, one events page per poll after the transcript walk is idle. `false` leaves those older files alone. New attachments are still saved. Not a chat command |
| `CHAT_MEDIA_BACKFILL_DECRYPT_ATTEMPTS` | Default 5. Undecrypted catch-up pages for one chat before the remaining files are marked unavailable. Whole number from 1 to 100 |
| `LOG_TZ` | IANA zone for log timestamps, such as `America/New_York`. Unset uses the system zone. The stamp keeps a numeric offset |
| `X_COMBOT_SKIP_BACKLOG` | Set to `1` to re-seed each stored Chat watermark at the newest message on the first poll of this process. Unset replays from the stored watermark |
| `TOKEN_PATH` | Default `data/tokens.json` |
| `DISCORD_BOT_TOKEN` | Discord bot token for the optional Chat ↔ Discord bridge. Unset leaves the bridge off |
| `DISCORD_BRIDGE_CONFIG` | Optional path to the links JSON. Default is `discord-bridge.json` next to the database |

`config/default.yaml` holds welcome and leave text (leave is on), rules, public help (including `!imagine`, `!video`, `!voice`, `!troll`, `!roast`, and `!linkroast`; admin commands are `admin_help`, shown by `!admin`), flood (off by default: `max_messages: 0` disables it; `window_ms` stays 8000 and `mute_ms` stays 300000 so a group can turn it back on with `!set flood_max_messages` above 0), warn limit (3, then a 1-hour mute), keyword and regex filters, poll interval, Activity catch-up, LLM context and rate limits (8 calls per user per conversation per minute), XP, and the adult-image switch (off). Imagine backend, Chrome profile, CDP URL, model, aspect ratio, `BOOBS_IMAGE_PROVIDER`, `BOOBS_IMAGINE_APP`, the public CDN URLs (including `BOOBS_IMAGINE_PUBLIC_BOOTY_URLS` and the three per-command video URL lists), the video model, duration, aspect ratio, and resolution, and the voice language are env-only. `!voice` personas are fixed in the bot. Per-conversation `!set` values are stored in SQLite and merged on top. Chat message edits are stored and are not commands. Reaction removals and typing indicators are dropped. A reaction-add is used for XP only; it is not filtered or deleted.

SQLite also holds warns, notes, mutes, flood timestamps, processed event ids, watermarks, LLM and adult-image rate timestamps, XP, the per-conversation `!troll` list, the per-conversation `!troll all` flag and per-user troll-all cooldowns, the per-conversation `!linkroast` flag and per-user roast times, filed `!request` payloads (`feature_requests`), the moderation audit log (`moderation_audit`, shown by `!audit`), the Chat message index used to turn a sequence id into a sender, and the decrypted encrypted-group transcript (`chat_history_messages`, `chat_history_membership`, `chat_history_media`, `chat_media_backfill`). It does not store prompts or the last-8 image memory (that list lives in the process).

## Production deployment

The bot runs on a small host as a systemd service under its own account. A supervisor script restarts it after a crash, and a console on the attached monitor shows that log. The unit and the supervisor are in [docs/pi.md](docs/pi.md). Automatic updates, version numbers, nightly encrypted backups, log rotation, the host firewall, image generation staying off until enabled, and optional private alerts are in [docs/OPERATIONS.md](docs/OPERATIONS.md). The console, digests, and seasons are below.

## Operations

The live process is `scripts/run-live.sh`. It writes `/tmp/x-combot.pid`, appends to `logs/bot.log`, and restarts the bot after a crash (5 seconds, then up to 60). Stop it with `kill "$(cat /tmp/x-combot.pid)"`. SIGTERM exits the supervisor after it stops the bot. It does not start another copy. A Raspberry Pi unit should use `Restart=on-failure` so systemd restarts the supervisor only when the supervisor itself fails. See [docs/pi.md](docs/pi.md).

On SIGTERM the bot does not start a new token refresh. A refresh that is already in flight gets up to 5 seconds to finish writing `data/tokens.json` before the process exits. The supervisor sends SIGTERM and waits `TERM_GRACE_SEC` (default 15 seconds) before SIGKILL, both when the hang watchdog stops a frozen bot and when the supervisor itself is stopping. That wait used to be 10 one-second checks. The bot also closes the Activity stream and the database before it exits. An unhandled rejection exits 90. An uncaught exception exits 91. Exit 76 asks for a self-heal restart. The supervisor restarts 76, 90, and 91. Exit 75 is still the expired login and waits.

X API and OAuth token calls time out (20 seconds for JSON, 60 seconds for a media body) and retry a transient 5xx up to 3 times with jitter. A thrown timeout is retried for GET only, so a lost token-refresh response is not sent again. 401, 402, and 429 are unchanged.

Exit code `75` means the X login expired. The supervisor logs that it is not restarting and waits for re-auth instead of the usual crash backoff. Manual check, from a temp directory with the supervisor stopped: `X_COMBOT_SUPERVISOR_TEST=wait-for-reauth X_COMBOT_REAUTH_POLL_SEC=1 X_COMBOT_TOKEN_FILE=/tmp/tokens.json X_COMBOT_REAUTH_MARKER=/tmp/reauth-needed X_COMBOT_LOG=/tmp/bot.log ./scripts/run-live.sh` stays up while the marker exists and the token file is unchanged, then returns after the token file changes or the marker is removed. `tests/run-live-reauth.test.ts` covers that wait.

### Export local chat history

This is an operator script, not a chat command. It does not appear in `!help`. An assistant runs it on the bot's machine and hands the owner the file.

`npm run history:export` opens `DATABASE_PATH` (default `data/bot.sqlite`) read-only. It can run while the bot is up. It does not checkpoint, migrate, or write the database, including the WAL. The terminal prints one line: the file path, the message count, and the date range. Message text is not printed there unless `--stdout` is passed. The file is mode `0600`. The default directory is `exports/`, which is gitignored.

Times are `America/New_York`, labeled `ET` all year. A person is `@handle` or a display name. A raw numeric user id is not shown when a name is known. One text line per message:

```
2026-10-09 13:54 ET  @handle: text
```

A reply is `↳ reply to @handle`. Rows deleted in X are tagged `[deleted]`. Edits are tagged `[edited]` and keep the previous body as `(was: …)`. A saved attachment is `[image: data/chat-media/…]` (or `video`, `audio`, `gif`, `file`) on the same line. Several files are several tags. A message that only has the short marker, because backup is off or the file is not saved yet, stays `[image]`. CSV puts those tags in the `media` column. JSON adds `media_files` when a path exists and keeps `media` as the short marker. Those rows are included unless `--no-include-deleted` is set. This default is the export tool's own switch. It does not follow `CHAT_HISTORY_INCLUDE_DELETED`. `--members` inserts join, add, and leave lines in time order inside the chat. `--search` uses FTS5 when this SQLite build has it, and `LIKE` otherwise. `--limit` keeps the newest N messages and writes them oldest first. A group name is shown when that conversation has a `group_name` note (`!note group_name …`) or `group_name` in `conversation_settings`.

```
npm run history:export -- --list
npm run history:export -- --chat gYOUR_GROUP_ID --since 7d --format md
npm run history:export -- --from @alice --search "ship name" --members --out /tmp/alice.txt
```

| Option | Meaning |
| --- | --- |
| `--list` | Inventory only. No transcript file |
| `--chat <id>` | Repeatable. Default is every chat |
| `--since`, `--until` | ISO date (`2026-10-09`), ISO timestamp, New York wall time (`2026-10-09 13:54`), or a relative age (`30m`, `12h`, `7d`, `2w`) |
| `--from <@handle or user id>` | That sender only |
| `--search <text>` | FTS5 when available, otherwise `LIKE` |
| `--include-deleted` | Default. `--no-include-deleted` leaves those rows out |
| `--members` | Join, add, and leave lines in time order |
| `--format txt\|md\|csv\|json` | Default `txt` |
| `--out <path>` | Default `exports/<chat-or-all>-<timestamp>.<ext>` |
| `--limit N` | Newest N messages, written oldest first |
| `--stdout` | Print the transcript after the summary line |

A date with no clock time is that calendar day in `America/New_York`. `--until 2026-10-09` includes that whole day.

Host boot runs `scripts/boot-start.sh` from the `start-sand-box` hook. Boot lines go to `/tmp/x-combot-boot.log`. From the repo root, install or refresh that hook with `sudo ./scripts/install-box-boot-hook.sh`. If an image refresh removes the hook marker, boot logs a warning with that command. It does not run sudo.

An image refresh can keep the repo, `data/`, and `.env`, and drop `node_modules/`. Before the bot starts, `scripts/ensure-deps.sh` (from both launchers) runs `npm ci --no-audit --no-fund` when `node_modules/.bin/tsx` is missing, or when an installed package version differs from `package-lock.json`. Optional packages that are not installed for this platform, dev-only packages that are absent, lockfile mtime, and `node_modules/.package-lock.json` do not cause an install. If the registry is unreachable and `tsx` is already usable, startup continues without deleting `node_modules`. If `npm ci` fails, it tries `npm install --no-audit --no-fund` once. If that fails and `tsx` is still missing, it logs the npm exit code and exits non-zero. If `tsx` is still there, it logs a warning and starts. It does not retry in a loop. `/tmp/x-combot-npm-ci.lock` keeps a second launcher from installing at the same time. One line is written before the install and one after, to the boot log and `logs/bot.log`. The launchers do not read or print `.env`. `tests/ensure-deps.test.ts` covers the missing-`tsx` path with a stub `npm`.

A VM pause can leave `tsx src/index.ts` alive with a dead Activity socket and a Chat poll that never runs again. The process writes `/tmp/x-combot.heartbeat` every 60s (`HANG_HEARTBEAT_MS`, `HANG_HEARTBEAT_FILE`). A gap over 3 minutes (`HANG_WALL_JUMP_MS`) is treated as a resume. A stream with no bytes or keepalive for 5 minutes (`HANG_STREAM_STALE_MS`) is treated as dead. The stream supervisor reconnects first, after `ACTIVITY_STREAM_BYTE_STALE_MS` (default 60 seconds) with no bytes at all. Keepalives keep both clocks fresh. Either a byte-dead socket or a wall-clock jump closes and reopens the Activity stream and schedules the Chat poll immediately. That catch-up is one history read of the most recently active encrypted group (`CHAT_WAKE_MAX_GROUPS`, default 1). The other groups stay on the normal poll rotation. It skips commands older than `CHAT_WAKE_COMMAND_MAX_AGE_MINUTES` (default 30). The first 429 or 402 sets the existing rate-limit backoff and does not call X again until that wait ends. A backoff already running skips the read. See [Poll, Activity, watermarks](#poll-activity-watermarks). If the stream still has no bytes 3 minutes later (`HANG_RECONNECT_GRACE_MS`), the process logs one warning and exits non-zero so `run-live.sh` starts it again. That exit is limited to once per 30 minutes (`HANG_RESTART_COOLDOWN_MS`), recorded in `/tmp/x-combot.last-restart` (`HANG_RESTART_STAMP`). Inside the cap, it keeps reconnecting. The supervisor is the backstop when the event loop itself is frozen: after a 5 minute grace (`HANG_GRACE_SEC`) it checks the heartbeat every 60s (`HANG_CHECK_SEC`) and, if the file is older than 10 minutes (`HANG_STALE_SEC`), sends SIGTERM, waits `TERM_GRACE_SEC` (default 15s), then SIGKILL, using the same stamp. A second kill inside the cap is logged and skipped. Manual check: after the grace window, `touch -d '15 min ago' /tmp/x-combot.heartbeat` and confirm one restart warning in `logs/bot.log`. Touch it again within 30 minutes and confirm the suppression warning. `tests/hang-watchdog.test.ts` covers the in-process decisions.

## Layout

```
src/index.ts            # poll loops, Chat listen policy, Activity stream/webhook
src/bot/engine.ts       # commands, XP, LLM dispatch
src/bot/chat-history.ts # encrypted group transcript in SQLite
src/chat/media-backup.ts # decrypted Chat attachments under data/chat-media
src/bot/feature-request.ts # !request Q&A, pending JSON file, optional webhook, owner DM
src/bot/parser.ts       # command and wake parsing
src/bot/status.ts       # !status text from in-process health (no extra API calls)
src/bot/games/          # !dice, daily size, !minesweeper, word/solo, multiplayer, casino, and the !games catalog
src/bot/xp.ts           # level curve and + / -
src/bot/imagine.ts      # API Imagine client (IMAGINE_BACKEND=api), adult prompts, !imagine checks
src/bot/imagine-backend.ts # browser|api switch; browser generators do not call the generations API
src/bot/imagine-browser.ts # Playwright worker for https://grok.com/imagine (@0xMatt66 Chrome session)
src/bot/imagine-public.ts # optional imagine-public.x.ai JPEG fetch (static URLs, no browser)
src/bot/imagine-toggle.ts # !imagine / !video on/off file (data/imagine-toggle.json)
config/booty-bank.example.txt # example !ass CDN list; not loaded automatically
src/bot/video.ts        # API video client (IMAGINE_BACKEND=api) and !video checks
scripts/imagine-browser.ts # one-shot check of the same Chrome worker (`npm run imagine:browser`)
src/bot/voice.ts        # xAI text-to-speech client and !voice checks
src/bot/troll.ts        # !troll and !roast copy, roast prompts, and reply cleanup
src/bot/linkroast.ts    # !linkroast copy, link detection, and reply cleanup
src/bot/timeline.ts     # public timeline cache for !ask, !troll, !roast, and !linkroast
src/bot/user-context.ts # which account a question or @mention is about
src/bot/web-search.ts   # keyless DuckDuckGo HTML search for the web_search tool
src/llm/tools.ts        # lookup_user_timeline and web_search tool schemas
src/llm/workers.ts      # in-process LLM worker pool (max 5, queue the rest)
src/llm/agent.ts        # tool loop and parallel asks; does not call other assistants
src/bot/recent-images.ts # last 8 posted URLs and hashes, in memory
src/bot/image-search.ts # duckduckgo, keyless Bing HTML, reddit, serpapi, Azure bing
src/chat/listen.ts      # CHAT_LISTEN all | allowlist | off
src/chat/poller.ts      # catch-up poll, inbox discovery, watermarks
src/chat/activity.ts    # stream/webhook parse and intake
src/ops/                 # status board, alerts, digests, seasons, private owner menu
src/hang-watchdog.ts    # pause/resume and dead Activity stream recovery
src/chat/identity.ts    # key file and Juicebox unlock
src/store.ts            # SQLite, including processed_events and watermarks
src/cli/history-export.ts # read-only query and transcript formats for the operator export
src/cli/imagine.ts      # operator on/off CLI (`npm run imagine`), not a chat command
config/default.yaml
scripts/oauth.ts
scripts/chat-register.ts
scripts/chat-rotate.ts
scripts/history-export.ts # operator export (`npm run history:export`), not a chat command
scripts/imagine.ts        # operator on/off for !imagine and !video (`npm run imagine`)
scripts/run-live.sh       # live supervisor (pidfile, bot.log, restart backoff)
scripts/boot-start.sh     # boot hook launcher
scripts/ensure-deps.sh    # npm ci when tsx is missing or an installed version differs
scripts/x-combot.service  # example systemd unit (placeholders; see docs/pi.md)
scripts/install-box-boot-hook.sh
scripts/xcombot-update.ts  # update/rollback CLI used by the timer, not by the bot process
scripts/release.ts         # stamp CHANGELOG and tag vX.Y.Z (`npm run release -- minor|patch`)
scripts/install-updater.sh # install the update timer; backups are opt-in (--with-backups)
scripts/backup-state.sh    # encrypted state archive
src/update/                # update decisions, health checks, announcements
```

Tests use `MockXClient` and `MockLlmClient`. Production uses `fetch` against `https://api.x.com`. Chat ciphertext in CI is the upstream chat-xdk fixture (`tests/fixtures/sdk_vectors.json`), not a live account.

## Still true, so do not assume otherwise

- No documented kick or remove-participant endpoint on classic DMs or Chat.
- No v2 streaming for classic group DMs. Encrypted Chat can use Activity `chat.received`.
- Delete of another participant's classic DM is not in the documented v2 contract. `!purge` cannot exceed that. It reports how many deletes succeeded and how many failed.
- Chat delete needs a sequence id. `delete_for_all` removes any message when this account is a group admin. `!purge <n>` deletes n live messages, newest first (hard cap 100), skips ids already deleted, and also deletes the command line. A rate limit stops the purge and is what the reply reports. Command cleanup does not retry an id already stamped deleted, and it stops when the bot is no longer a member of the group.
- The local key file is unencrypted identity material. Do not log or commit it.
- chat-xdk wraps one public key version per user (the newest in the list). One rotate cannot wrap every historical key for the same user.

## Console, alerts, digests, seasons

These switches live in `config/default.yaml` under `ops:` and can be overridden with environment variables. Tokens are environment-only. Do not commit them.

`!summarize` was already implemented. It recaps stored history through the configured LLM. `!catchup` (also `!summarize me`) is the new variant: messages since the caller last spoke, or the last `OPS_CATCHUP_HOURS` (default 12). An explicit `!catchup 4` uses that many hours. Input is capped (`OPS_SUMMARIZE_MAX_MESSAGES`, `OPS_SUMMARIZE_MAX_CHARS`) and uses the same per-user LLM rate limit as `!ask`.

`!search <words>` and `!whosaid <phrase>` read the FTS index for the current group only. `!quote` saves the message you reply to. `!quotes` lists the board.

`!leaderboard` is this month's XP and grow board. `!top` stays the lifetime XP list. `!halloffame` lists past months. `!halloffame all` and `!leaderboard all` are owner-only cross-group views. Seasons roll on the month in `America/New_York`. `OPS_SEASON_RESET=soft` (default) archives standings and leaves lifetime XP alone. `hard` also zeros lifetime XP and grow length. `OPS_SEASONS_ENABLED=false` turns the boards off.

`!digest` is admin-only and off for every group until an admin runs it (`!digest on`, `!digest daily on`, `!digest weekly on`, `!digest off`). Nothing is scheduled until `OPS_DIGEST_ENABLED=true`. An optional flag in `.env.example` also copies each recap to the operator alert channel. Times use `America/New_York`.

`!ops` and `!backup` are owner-only. `!ops` is the same summary as the console screen. `!backup` runs `OPS_BACKUP_COMMAND` (default `/usr/local/sbin/xcombot-backup.sh`) with no shell, then reports success or failure. A failure can also notify the operator alerts channel. A run that is not allowed to start says so and does not send that alert. The command string cannot contain shell metacharacters. The private menu runs that root script through `sudo -n` and `/usr/local/sbin/xcombot-backup` when the helper is installed. A different `OPS_BACKUP_COMMAND` is left as written. The one-time host setup is in [docs/OPERATIONS.md](docs/OPERATIONS.md).

### Environment

| Variable | Default | Role |
| --- | --- | --- |
| `OPS_TIMEZONE` | `America/New_York` | Screen, digests, seasons |
| `OPS_DASHBOARD_ENABLED` | `true` | Write the local status file |
| `OPS_STATUS_PATH` | beside the database | Status file path |
| `OPS_DASHBOARD_HTTP` | `false` | Optional status page |
| `OPS_DASHBOARD_HOST` | `127.0.0.1` | Loopback only. Any other host is refused |
| `OPS_DASHBOARD_PORT` | `8765` | Used only when the page is on |
| `OPS_DASHBOARD_TOKEN` | unset | Required to open the page. Minimum 16 characters. Not read from YAML |
| Alert bot token | unset | Name is in `.env.example`. Alerts stay off when unset |
| Alert chat id | unset | Name is in `.env.example`. Both must be set |
| `OPS_DISK_USED_PERCENT` | `85` | Disk alert threshold |
| `OPS_ALERT_DEDUPE_MS` | `600000` | Repeat-alert gap |
| `OPS_ALERT_ERROR_THRESHOLD` | `3` | Errors in the window before an alert |
| `OPS_ALERT_ERROR_WINDOW_MS` | `300000` | Error window |
| `OPS_SUMMARIZE_ENABLED` | `true` | `!catchup` |
| `OPS_SUMMARIZE_MAX_MESSAGES` | `40` | Catch-up cap |
| `OPS_SUMMARIZE_MAX_CHARS` | `6000` | Catch-up cap |
| `OPS_CATCHUP_HOURS` | `12` | Fallback window |
| `OPS_SEARCH_ENABLED` | `true` | `!search` / `!whosaid` |
| `OPS_SEARCH_LIMIT` | `5` | Result cap (max 10) |
| `OPS_QUOTES_ENABLED` | `true` | Quote board |
| `OPS_WATCHDOG_ENABLED` | `true` | Self-heal check |
| `OPS_WATCHDOG_QUIET_MS` | `1200000` | Quiet window before a canary |
| `OPS_WATCHDOG_GRACE_MS` | `180000` | Wait after the in-process reconnect |
| `OPS_SELF_HEAL_EXIT_CODE` | `76` | Distinct from re-auth exit 75 |
| `OPS_BACKUP_COMMAND` | see config | External backup program |
| `OPS_BACKUP_TIMEOUT_MS` | `120000` | Kill the program after this |
| `OPS_DIGEST_ENABLED` | `false` | Bot-wide digest switch |
| `OPS_DIGEST_DAILY_HOUR` | `8` | Local hour |
| `OPS_DIGEST_WEEKLY_WEEKDAY` | `1` | Monday = 1 … Sunday = 7 |
| `OPS_DIGEST_WEEKLY_HOUR` | `9` | Local hour |
| Digest mirror | `false` | Also send digests to the alert channel. Name is in `.env.example` |
| `OPS_SEASONS_ENABLED` | `true` | Monthly boards |
| `OPS_SEASON_RESET` | `soft` | `soft` or `hard` |
| `X_COMBOT_TTY_MODE` | `dashboard` | `dashboard` or `log` for the console unit |

Alerts (when the control bot or both alert variables in `.env.example` are set) cover startup, re-auth (exit 75), repeated errors, self-heal recovery, low disk, and backup failure. Text is redacted before it is sent. The same events are not sent again inside the dedupe window.

The self-heal check does not start a second process. If no events arrive for the quiet window and an authenticated `GET /2/users/me` canary fails, it reconnects the stream in-process, waits, and then exits `76` so the existing supervisor starts the next process. Exit `75` is still re-auth and is not restarted. After the new process is up it tells the owner "back online" and sends the same line to alerts when alerts are configured.

### Discord bridge

An optional two-way copy between one encrypted X Chat group and one Discord channel. It is off until `DISCORD_BOT_TOKEN` is set and a links file exists next to the database (`data/discord-bridge.json`, or `DISCORD_BRIDGE_CONFIG`). Missing either one makes no Discord connection and does not change Chat behavior.

The bridge runs inside this process. It reads Chat messages from the same Activity stream and catch-up poll the moderator already uses, and it sends through the existing Chat path. It does not keep a second X login.

1. Create a Discord application, add a bot, and enable **Message Content Intent**.
2. Invite the bot with View Channel, Send Messages, Read Message History, Attach Files, and optionally Manage Webhooks.
3. Copy `config/discord-bridge.example.json` to the links file. Set `XConversationId`, `DiscordChannelId`, and `Direction` (`ToDiscord`, `ToX`, or `Bidirectional`; default `Bidirectional`).
4. Put the token in `.env` and restart.

X messages post as `**@handle (X):** text`, or through a channel webhook with the sender's name when Manage Webhooks is granted. Discord markdown in that text is escaped, including masked links. Discord messages post as `[Discord] DisplayName: text`. The default is a plain relay: Discord → X does not run the group's filters, flood checks, or mutes (`ModerateDiscordRelays` is false), and X → Discord still copies a message the bot deleted for a filter or mute hit (`RelayDeletedXMessages` is true). Set `ModerateDiscordRelays` to true to apply those X-side checks to Discord relays, and set `RelayDeletedXMessages` to false to skip the Discord copy after a successful delete. Setup, loop prevention, and the Pi paths (`/opt/x-combot`, data on `/mnt/xcombot-nvme/data`) are in [docs/discord-bridge.md](docs/discord-bridge.md).

### Telegram control panel

A private menu on Telegram. It is off until `TELEGRAM_CONTROL_BOT_TOKEN` and `TELEGRAM_CONTROL_ALLOWED_USER_IDS` are both set. It uses long polling (`getUpdates`) over outbound HTTPS. It does not open a port and it does not register a webhook.

1. In Telegram, open `@BotFather` and create a bot. Copy the token into `TELEGRAM_CONTROL_BOT_TOKEN`.
2. Send `/start` to that bot from the owner account. Telegram shows the numeric user id in the bot API or in a client that displays it. Put only that number in `TELEGRAM_CONTROL_ALLOWED_USER_IDS`. Several ids are comma-separated. A username is rejected at startup.
3. Start the bot. `/start` or `/menu` opens the menu. Only a private chat from an allowed id is answered. Anyone else in a private chat gets one short refusal. Group chats are ignored.

Restart uses the updater's service helper through `sudo -n` when `/usr/local/sbin/xcombot-service-ctl` is installed and the unit is active. Otherwise it exits `77` and the supervisor starts the process again. The host is not rebooted.

Menu buttons keep working after a restart. A button that cannot run is replaced with a fresh home menu. A tap is acknowledged before the screen loads, and a slow screen does not block the next tap. Destructive actions (restart, update, rollback, kick, ban, broadcast, season reset, hard reset) ask for a confirm button that expires after one minute.

Update and rollback queue the same request files as `!update` and `!rollback`. Pause, resume, and announcement on/off use the updater's state file.

The log view keeps the newest lines. Dashboard and Log write the console mode file, and the console script applies that mode within a few seconds. Restart the console unit once after upgrading so it is watching that file.

Welcome check shows how often a missed join is read when the live Activity stream misses it, and changes that interval. Presets are 30 seconds, 1 minute, 2 minutes, 5 minutes, 10 minutes, and 15 minutes. Custom and Set check take a length such as `90 seconds` or `2 minutes`. Use default clears the saved value. A tap confirms the choice, marks it, and points back. The same tap confirms again. The saved time is what runs on the next check when Activity is on, including when `CHAT_POLL_INTERVAL_MS` is set. With no saved value, that variable is used, then `activity.poll_interval_ms`. The same allowed-user gate as the rest of this menu applies. `!help` is unchanged: this is not a chat command.

Setup, the menu, quiet hours, and the alert list are in [docs/telegram-control.md](docs/telegram-control.md). A quiet chat does not alert while the live connection is up. The connection alert is one message per outage. The menu does not link to another bot. `!backup` says when it is not allowed to start. `!help` is otherwise unchanged.

### Pi console

The status screen is a terminal program (`npm run dashboard` or `scripts/tty1.sh`). It does not listen on a network port. The optional page is off unless `OPS_DASHBOARD_HTTP=true` and `OPS_DASHBOARD_TOKEN` are both set. That listener binds `127.0.0.1` only, requires `Authorization: Bearer`, and refuses any other bind address. Do not publish it.

Example units are `deploy/x-combot-dashboard.service` (status screen) and `deploy/x-combot-console.service` (log tail). Edit `WorkingDirectory`, `ExecStart`, and `User=` to the install. They are not wired to a public address.

Switch tty1 to the screen:

```bash
sudo cp deploy/x-combot-dashboard.service /etc/systemd/system/
# edit WorkingDirectory, ExecStart, and User=
sudo systemctl disable --now x-combot-console.service
sudo systemctl daemon-reload
sudo systemctl enable --now x-combot-dashboard.service
```

Switch back to the raw log:

```bash
# one unit: set Environment=X_COMBOT_TTY_MODE=log and restart it
# or:
sudo systemctl disable --now x-combot-dashboard.service
sudo systemctl enable --now x-combot-console.service
```

The private menu writes `data/console-mode` (`dashboard` or `log`). `scripts/tty1.sh` watches that file and switches the monitor within a few seconds. Restart the console unit once after upgrading so it is running that script.

### Restore

Stop the bot first. Decrypt a backup yourself, then:

```bash
npm run restore -- /path/to/decrypted-backup
```

`scripts/restore.sh` refuses to run while `x-combot.service` is active or `tsx src/index.ts` is running. It copies `bot.sqlite`, `chat-keys.json`, `chat-remote-keys.json`, `tokens.json`, and `.env` into the install and sets mode `0600`. It does not decrypt and it does not print file contents.

## Contributing

Every pull request updates this README, the `!help` / `!admin` text in `config/default.yaml`, and the `## Unreleased` section of `CHANGELOG.md`. Public bullets are safe to post in a group. Internal bullets are not. The version bump and git tag happen when the change is released (`npm run release -- minor` or `patch`), not inside each feature PR. Do not commit secrets, tokens, or local state.
