# Origami Live — GitHub Release notes (template)

Paste this into the GitHub Release that ships `OrigamiLive.exe`. Fill every
`{{PLACEHOLDER}}` before publishing. Build the exe from this repo with
`npm -w origami-serve run build:exe` (Node SEA — deliberately **not** code-signed).

---

## v0.3.3 — what's new
v0.3.2 was not published on its own: this release carries it too.
- **Three tools instead of a long list** — an agent gets `search`, `execute` and `look`, with a guide for each kind of fold. The full list is at `http://127.0.0.1:8765/mcp/all`, or with `OrigamiLive mcp --surface tools`. An AI program with permission rules for single tool names asks you again.
- **Stage, Model and Circuit** — an agent can make and change the three new kinds of fold, and sees a picture of the result.
- **Templates** — `create_deck` can start from a template.
- **Older Folio stays safe** — a deck with a Stage, a Model or a Circuit is not written for a Folio that is too old to show it. The agent is told which version you need.
- **Files from other people** — the helper tells Folio if a file was made on this computer. A file from somebody else opens locked, also when Go Live serves it: nothing loads from the internet until you press Unlock.
- **The right tab** — an answer from one browser tab no longer counts for another one.
- **Requires** — Origami Folio 0.7.0 needs Origami Live 0.3.3. An older helper shows the update nudge.

## v0.3.2 — what's new
The helper now has 133 tools (0.3.1 had 126).
- **New tools** — `read_fold_html` and `replace_in_fold` read and change the HTML of a free fold. `record_build` records how a document is built, in the editor's timelapse. `board_comments_list`, `board_comment_add`, `board_comment_reply` and `board_comment_resolve` read and write whiteboard comment threads, and the agent signs as an agent.
- **Changed tools** — `ledger_format` also sets a ledger's KPI cards, table style and conditional formats, and keeps the editor's key order. `board_add_nodes` places an image in one call and draws a smooth path through points with `through`.
- **Clearer refusals** — a refusal about an unknown chunk, deck, proposal, node or asset id names the tool that lists them.
- **Stricter writes** — an asset value is used as a URL only when it is a `data:image` URI, and one check for inert SVG serves the agent tools and the editor.
- **A stale link does not block a good one** — when one browser link is out of date, a link that is current still carries live work. `list_open_decks` and `status` mark a deck that is on the out-of-date link with `outOfDate: true`.
- **`--version` and `--help`** — `OrigamiLive.exe --version` and `--help` print and exit. An argument the helper does not know is named and ignored. Before, it ran the install flow and replaced the installed helper. Run it with no argument to install.
- **Requires** — Origami Folio 0.6.20 needs Origami Live 0.3.2. An older helper shows the update nudge.

## v0.3.1 — what's new
This is the first public release since v0.2.8. It also carries the work of 0.3.0, which was not published on its own.
- **No Allow step for agents** — with Origami Live on, a configured MCP client acts at once: the first write to a deck open in a tab lands, `open_deck` opens a file anywhere on the machine, and `add_asset` reads any image path it is given. The consent bar, the badge `!` and the Access list are gone. The cost: a configured agent can open and change any Origami deck file (`.origami.html`) and read any image file it names, without a click. Origami Live off and Pause still stop every write.
- **Requires** — Origami Folio 0.6.18 needs Origami Live 0.3.1. An older helper shows the update nudge.

## v0.3.0 — what's new (not published on its own; carried by v0.3.1)
- **A persistent Origami Live service** — one local service per user owns the MCP port `http://127.0.0.1:8765/mcp`, with a WebSocket link to the browser. It survives a browser close and an agent restart, and it stops after 30 minutes with no link and no MCP request, or on `OrigamiLive stop`. No dropped port, no 1 MB limit on a deck, and a stable workspace.
- **Setup and self-update** — two-step setup with a Connect an agent screen. The helper checks this repository's releases; when you click Update, it downloads `OrigamiLive.exe`, checks it against `OrigamiLive.exe.sha256` and replaces itself.
- **A stdio entry** — `OrigamiLive mcp` lets a client that only starts a command connect; it starts the service if it does not run.

## v0.2.8 — what's new
- **One Allow per file** — `open_deck` consent remembers one approval per file for the armed session, so the banner does not repeat on later calls. A deny stays retryable, and disarm revokes every approval.
- **Board MCP surface** — carries the 0.5.23 Board tools: `autoParent`, `instanceRootId`, `board_group`, `board_ungroup`, `board_icon_import`, and the `events/*` methods (subscriptions, callback verification and signed webhook delivery).

## v0.2.7 — what's new
- Rebuilt from the 0.5.23 source: 104 tools (69 `board_*`), including `board_group`, `board_ungroup` and `board_icon_import`; `board_add_nodes` accepts `autoParent`; `board_instance_insert` returns `instanceRootId`; `server/discover` advertises events and `events/list` returns 3 definitions.

## v0.2.6 — what's new
- **Board tools on the local MCP port** — `board_fold_create`, `board_add_nodes`, `board_render` and the rest of the board family now sit beside the deck tools at `http://127.0.0.1:8765/mcp`.

## v0.2.5 — what's new
- **Images through the AI connection** — an agent can add an image to the open deck.
- **Automatic reconnect** — the AI connection recovers after a drop.
- The extension requires 0.2.5 or newer.

## v0.2.4 — what's new
- **The packaged exe starts** — sharp is loaded lazily, so the SEA build starts and image tools work.
- **Task scopes enforced** — the helper checks the scope of each AI task.

## v0.2.3 — what's new
- **Standard MCP clients can connect** — the MCP port accepts the 2025-11-25 handshake as well as 2026-07-28. Spec-compliant clients (Claude Code, the TypeScript SDK) no longer get a 400 on `initialize` when they omit the protocol version header on the opening request.
- Carries the current monorepo MCP + runtime bake (dual-protocol transport fix from Folio 0.5).

## v0.2.2 — what's new
- **Local video over Go Live** — when the deck is saved, Go Live now serves the deck's own folder, so a video beside the deck (a relative path like `media/intro.mp4`) streams and scrubs over http instead of 404ing. The deck's bytes still come from the editor (unsaved edits keep working) and your folder is never written to.
- **Media-only siblings** — serving the folder is restricted to media and asset extensions (`mp4 m4v webm ogv mov png jpg jpeg gif webp avif svg`); every other path answers 404, so the helper cannot be used to read the other files in the folder.
- **An unsaved deck is unchanged** — with no folder known, Go Live still serves a temporary copy.
- **LAN share stays private** — the QR server keeps its own temporary copy of the deck and never exposes your folder.
- **Honest editor placeholder** — the Studio canvas shows a placeholder for a local video instead of a dead black player, and the video panel's hint now states where a local file actually plays (opened from disk, or Go Live with the deck saved).

## v0.2.1 — what's new
- **Seekable local video** — the helper now answers HTTP `Range` requests: `Accept-Ranges: bytes`, a `206 Partial Content` reply with `Content-Range` and the requested slice, and `416` when the range is unsatisfiable. A video that sits beside the deck streams and scrubs instead of downloading whole.

## Origami Live v{{VERSION}}

A tiny, free helper that serves your Origami deck on **localhost**, so a single
`.origami.html` file behaves like a real web page. One download, one double-click —
no Node, no npm, no terminal.

### What it unlocks
- **Video & dashboards play inline** — YouTube, Vimeo, Power BI and other embeds, instead of a fallback link card.
- **Smooth, seekable video** — big local videos stream and scrub cleanly (no `file://` stutter).
- **Live data** — slides can fetch live numbers: a chart, a KPI, a status board that's current at present-time.
- **Watch it build** — connect an AI coding tool via `origami-mcp` and watch slides appear in real time. The local endpoint is tokenless: paste the URL alone, with no key to copy or keep current.
- **Share to the room** — a read-only QR link so anyone on your Wi-Fi can view the deck on their own device (view-only, key-gated).

### Install
1. Download **OrigamiLive.exe** from the Assets below.
2. Double-click it once. It registers itself with your browser and opens a short welcome page.
3. Back in the Origami Studio, click **Go Live**.

### The Windows warning — please read
Origami Live is **free and source-available**, and it isn't code-signed (a certificate is a
recurring cost we'd rather not put on a free tool yet). So Windows SmartScreen may show a
blue **"Windows protected your PC"** screen the first time you run it.

- Click **More info → Run anyway**.
- This is the *unrecognized-publisher* warning, **not** a malware detection.
- Don't take our word for it — the entire source is in this repo. Read it, and build the
  exe yourself with `npm -w origami-serve run build:exe` if you'd rather.

**SHA-256:** `{{SHA256}}` — verify your download matches.

### Private by design
- Serves to **127.0.0.1** (your machine) by default — nothing is uploaded, no account, no cloud.
- **Read-only**: it hands out the page and nothing else; a viewer cannot change your files.
- Serves the deck's own folder when it is saved (the deck plus media siblings only) — never the rest of your files; an unsaved deck is served from a temporary copy.
- Runs only while you're live; close the tab or press **Stop** and the server is gone.
- Network sharing (the QR) is **opt-in, per-session, key-gated, and view-only**; Windows asks once to allow it on your network.

### Uninstall
Delete the exe, then in a terminal remove the registration:
```
reg delete "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.origami.live" /f
```
(repeat for `BraveSoftware\Brave-Browser`, `Microsoft\Edge`, `Chromium` if you use them).

---
*Origami Live is part of Origami. Source: {{REPO_URL}}*
