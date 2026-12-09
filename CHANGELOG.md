# Changelog

Pull requests add bullets under `## Unreleased`.

`### Public` is safe to post in a group: name the command or feature in plain language.
`### Internal` is for security, reliability, and other operator notes. Group announcements collapse those to a generic line. They are not quoted.

`npm run release -- minor` or `npm run release -- patch` moves Unreleased onto the next version and tags `vX.Y.Z`. Minor is for new user-facing features. Patch is for fixes only. A major bump is manual: `npm run release -- major`.

If the checkout has no git tag, the running version is `package.json` `version`. This tree's baseline is `v1.0.0`.

## Unreleased

### Public

- The bot can report its version, update from the public branch, and roll back to a saved build.
- After a healthy update, groups where the owner is an admin get a short release note.

### Internal

- Reliability: a failed update returns to the last good version and is not tried again until a newer commit is published.
- This tree stays at v1.0.0 and includes the owner console, backup command, and season boards.

## v1.0.0 - 2026-12-09

### Public

- Group moderation, games, and image commands.

### Internal

- Initial public release.
