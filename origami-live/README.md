# OrigamiLive — source (published for transparency)

This folder is the complete source of **OrigamiLive** — the small local helper
distributed as `OrigamiLive.exe`. It's published here for one reason: so you can
**read exactly what the unsigned executable does before you trust it on your
machine.**

OrigamiLive runs a tiny web server on **`127.0.0.1`** (your machine only) so a
single `.origami.html` deck behaves like a real web page — letting embedded video
and dashboards play, big local videos stream smoothly, and (opt-in) a **view-only**
QR share to devices on your own Wi-Fi. It uploads nothing, needs no account, and
Go Live is read-only: a saved deck is served from its own folder (the deck and the
media files beside it only), an unsaved deck from a temporary copy.

It also hosts the **local MCP endpoint** the Studio's AI connection uses (an AI
coding tool builds the deck you have open). A browser extension cannot open a
listening port, so this helper is what owns it. That endpoint is **tokenless**: it
binds loopback and refuses any request that carries a browser `Origin` or a
non-loopback `Host` (the drive-by and DNS-rebinding walls). It does **not** protect
against another local process — anything already running on your machine can reach
it. That is a deliberate, stated trade.

Since 0.3.0 the MCP endpoint belongs to one **Origami Live service** per user. The
service keeps running after the browser closes, and stops after 30 minutes with no
browser link and no MCP request, or on `OrigamiLive stop`.

Since 0.3.1 **no step asks you to allow an agent**. With Origami Live on, an MCP
client that you configured can write to a deck open in a tab, open and change any
Origami deck file (`.origami.html`) on the machine, and read any image file it
names. Origami Live off and Pause stop every write.

Since 0.3.3 an MCP client can send a short **script** that calls several deck tools
in one step (the tool `execute`). The helper runs the script in a separate process
that has no file access and cannot start other programs; it reaches a deck only
through the same tools. The helper also keeps a note of the deck files that were
written on this computer, so Origami Folio can open a file from somebody else
locked.

The helper makes **one kind of outbound request on its own**: at start and once every 24 hours
it asks GitHub for the latest release of this repository, with a generic
`User-Agent: origami-live` and no personal data. It downloads a new version only
when you click Update, and checks the file against the release's `.sha256` asset
before it replaces itself. `{ "updateCheck": false }` in
`~/.origami/live/config.json` turns the check off. There is one other request, and only if you set it up: when
the environment of the helper names your own Databricks host and token, the tool
`refresh_sources` asks that host for the numbers of a ledger when your agent calls it.

## Source-available (proprietary)

This source is provided for **inspection and audit only**. OrigamiLive is
proprietary software — © 2026 Origami Labs, all rights reserved (see
[`../LICENSE`](../LICENSE)). You may **read** this code to satisfy yourself about
what the program does. You may **not** copy, modify, redistribute, or reuse it.

We publish it because trust in an unsigned download should come from being able to
read the source — not from blind faith.

## Where to look

- **`src/server.ts`** — the HTTP server. Note it's **read-only** (it only ever
  hands out the page; there is no write path), binds to `127.0.0.1` by default,
  and the LAN-share mode is gated behind a random per-session key
  (`randomBytes(16)`), so a port opened on your network reveals nothing without
  the key from the QR.
- **`src/host.ts`** — the entry point of the exe: the native-messaging host the
  browser extension talks to, and the `service`, `mcp`, `stop`, `status`,
  `uninstall` and `self-replace` modes.
- **`src/entry.ts`** — how the exe reads its command line: which word starts which
  mode. It runs nothing itself.
- **`src/service.ts`** — the Origami Live service: the loopback MCP port behind
  the Origin/Host guard described above, the workspace, and the link to the
  browser. `src/launcher.ts` starts it. The MCP server itself is `origami-mcp`.
- **`src/author.ts`** — the authoring session: what `open_deck` and `add_asset`
  may reach, and the task scope.
- **`src/link.ts`** — the loopback WebSocket between the service and the
  extension (no third-party WebSocket package).
- **`src/update.ts`** — the release check and the self-update: the one outbound
  request, the checksum check, and how the file is replaced.
- **`src/install.ts`** — where the helper installs itself
  (`%LOCALAPPDATA%\Origami\Live\`) and which browser registry keys it writes.
  `src/manifest.ts` holds the extension ids it accepts.
- **`src/clients.ts`** — the "Connect an agent" screen: the helper edits an AI
  client's own config file only when you click Add, changes only the `origami`
  entry, and keeps a backup that Undo restores.
- **`src/grants.ts` / `src/workspace.ts` / `src/paths.ts`** — the state the
  helper keeps under `~/.origami/live`.
- **`src/stdio-shim.ts`** — `OrigamiLive mcp`, for a client that can only start a
  command.
- **`src/cli.ts`** — the command-line entry point.
- **`src/welcome-html.ts`** — the post-install welcome page (no network, no
  tracking).
- **`host/setup-host.ps1`** — exactly what gets registered with your browser
  (the native-messaging manifest), so you can see what the install touches.
- **`build.mjs` / `build-exe.mjs` / `sea-config.json`** — how `OrigamiLive.exe`
  is produced (a Node Single-Executable Application), so the released binary can
  be traced back to this source.
- **`test/`** — the test suite (LAN-address selection, the server, the host, the
  service, install, self-update, the client config writers).

## What it does NOT do

- No telemetry, no analytics, no accounts, no uploads — read `src/server.ts`,
  `src/service.ts` and `src/update.ts` to confirm. The release check and the
  data source that you set up yourself, both described above, are the only outbound
  requests.
- Go Live doesn't serve the rest of your files — only the deck you chose to go
  live with and the media files (video and images) in its folder; any other path
  answers 404.
- LAN sharing is opt-in, per-session, key-gated, and **view-only** by
  construction (the server has no endpoint that writes).

## Building

`build.mjs` (bundle) and `build-exe.mjs` (Node SEA → `dist/OrigamiLive.exe`) are
the exact recipe used for the release. They run on Node 20 with esbuild; the
package is wired for the Origami toolchain, so they're here to be **read and
verified** rather than as a turnkey standalone build.

---
*Part of [Origami](https://origami.gratis). The Origami Studio extension and the
rest of Origami remain closed-source; only this helper is published, for the
transparency reasons above.*
