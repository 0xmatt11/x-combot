# Discord bridge

Two-way copy between an encrypted X Chat group and a Discord channel. The bridge runs inside the x-combot process. It reuses the bot's existing Chat read and send path. It does not start a second process, does not open `data/tokens.json` on its own, and does not add Chat event polling.

The feature is fully off when `DISCORD_BOT_TOKEN` is unset or the links file is missing. Startup then makes no Discord connection and does not change Chat behavior.

## Discord application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create an application.
2. Open **Bot**, create a bot, and copy the token into `DISCORD_BOT_TOKEN`. Do not commit the token.
3. On the same Bot page, enable **Message Content Intent**. The bridge needs that privileged intent to read channel text.
4. Open **OAuth2 → URL Generator**. Select scope `bot`. Select these bot permissions:
   - View Channel
   - Send Messages
   - Read Message History
   - Attach Files
   - Manage Webhooks (optional; without it the bridge posts as the bot instead of under the X sender's name)
5. Open the generated URL, pick the server, and invite the bot.
6. Copy the Discord channel id (enable Developer Mode in Discord, then right-click the channel → Copy Channel ID).

## Config file

Copy `config/discord-bridge.example.json` to the links file. The default path sits next to the SQLite database: `data/discord-bridge.json`, or the directory of `DATABASE_PATH` when that is set. `DISCORD_BRIDGE_CONFIG` overrides the path.

```json
{
  "Links": [
    {
      "XConversationId": "g2029561975647150382",
      "DiscordChannelId": "DISCORD_CHANNEL_ID",
      "Direction": "Bidirectional"
    }
  ],
  "IgnoreBots": true,
  "RelayOwnXPosts": false,
  "UseWebhooks": true,
  "ModerateDiscordRelays": false,
  "RelayDeletedXMessages": true
}
```

`Direction` is `ToDiscord` (X → Discord), `ToX` (Discord → X), or `Bidirectional`. An omitted Direction is `Bidirectional`. Write Discord channel ids as strings. A JSON number cannot hold a full snowflake.

Replace the example channel id with the real snowflake. A placeholder id is rejected and the bridge stays off.

Restart x-combot after the token and config are in place. The bridge starts from that moment and does not replay older X or Discord history.

## What is copied

X → Discord posts `**@handle (X):** text`. When the bot has Manage Webhooks, the same text is posted through a channel webhook named for the X sender. Discord markdown in the X text is escaped, including `[label](url)` masked links. `@everyone`, `@here`, role pings, and user pings are neutralized, and Discord is told to parse no mentions.

Decrypted Chat images, video, and files are attached when they fit Discord's upload cap (`DiscordMaxUploadBytes`, default 10 MiB). A larger file becomes a text marker.

Discord → X posts `[Discord] DisplayName: text` through x-combot's existing Chat send. Images, video, and audio use Chat media upload. Other files become a short text note.

The default is a plain Telecord-style relay:

- `ModerateDiscordRelays` is `false`. Discord text and media are copied into the X group as the bot. The group's filters, flood checks, and mutes do not run on that relayed content. Set it to `true` to apply the destination chat's filters to the text and captions, count Discord relay volume against that chat's flood window, and drop a relay whose Discord name matches a muted X member. Discord user ids are not treated as X user ids. A dropped relay does not post a bot warning.
- `RelayDeletedXMessages` is `true`. X → Discord copies a message even when the bot then deletes it for a filter, flood, or mute hit. Set it to `false` to skip the Discord copy and media decrypt after a successful moderation delete. If the delete failed or was skipped, the message is still copied.

## Loop prevention

- The Discord bot ignores its own messages and its own webhooks.
- Other Discord bots are ignored unless `IgnoreBots` is false.
- X event ids the bridge sent are recorded and skipped when they come back.
- x-combot's own non-bridge posts stay off Discord unless `RelayOwnXPosts` is true.
- A Discord or X send failure is retried a few times and does not stop moderation.

## Raspberry Pi

The live checkout is `/opt/x-combot`, running as the `xcombot` user. Bot state lives on `/mnt/xcombot-nvme/data`.

1. Put the token in `/opt/x-combot/.env`:
   ```
   DISCORD_BOT_TOKEN=...
   ```
2. Write the links file at `/mnt/xcombot-nvme/data/discord-bridge.json` (mode `0600`). That path is used when `DATABASE_PATH` is `/mnt/xcombot-nvme/data/bot.sqlite`. If `DATABASE_PATH` still points at the checkout `data/` directory, put the file there instead, or set `DISCORD_BRIDGE_CONFIG`.
3. Restart the service so the process reloads `.env` and the links file.

Do not put the token or the live channel id in git.
